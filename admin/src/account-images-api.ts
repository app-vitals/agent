/**
 * admin/src/account-images-api.ts
 * Account registries and images API (AENV-1.3), scoped by account in the path:
 *   POST/GET        /accounts/{accountId}/registries
 *   DELETE          /accounts/{accountId}/registries/{registryId}
 *   PUT             /accounts/{accountId}/registries/{registryId}/credential
 *   POST/GET        /accounts/{accountId}/images
 *   GET/DELETE      /accounts/{accountId}/images/{imageId}
 *   POST            /accounts/{accountId}/images/{imageId}/re-resolve
 * Reads: admin or platform.read/platform.ops. Writes: admin only.
 *
 * A registry's pull credential is write-only: responses carry `hasCredential`
 * and never the value, and nothing here logs or audits it.
 */

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import type { AccountImageRegistration } from "./account-image-registration.ts";
import type {
  AccountImageService,
  AccountImageView,
  AccountRegistryService,
  AccountRegistryView,
} from "./account-images.ts";
import type { IsAdminSession } from "./admin-session.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import {
  type AdminApiKey,
  type AdminAuthEnv,
  createAdminAuthFactory,
  requireAdminOrPlatformReader,
} from "./api-auth.ts";
import { stageConfigAudit } from "./audit-config-detail.ts";
import { ApiError, ForbiddenError } from "./errors.ts";
import { ErrorSchema } from "./openapi-schemas.ts";

export interface AccountImagesApiDeps {
  registries: Pick<
    AccountRegistryService,
    "create" | "list" | "get" | "delete" | "updateCredential"
  >;
  images: Pick<AccountImageService, "list" | "get" | "delete">;
  registration: Pick<AccountImageRegistration, "register" | "reResolve">;
  sessionSecret: string;
  adminApiKeys?: Map<string, AdminApiKey>;
  /** Re-derives the session admin flag from the allow-list per request. */
  isAdminSession?: IsAdminSession;
  agentTokenService: Pick<AgentTokenService, "validate">;
}

// ─── Schemas ──────────────────────────────────────────────────────────────────

const jsonError = { content: { "application/json": { schema: ErrorSchema } } };

const errorResponses = {
  401: { description: "Unauthorized", ...jsonError },
  403: {
    description: "Forbidden (not an admin or platform reader)",
    ...jsonError,
  },
  404: { description: "Not found", ...jsonError },
};

const AccountParamSchema = z.object({
  accountId: z
    .string()
    .min(1)
    .openapi({ param: { name: "accountId", in: "path" }, example: "clx1abc" }),
});

const RegistryParamSchema = AccountParamSchema.extend({
  registryId: z
    .string()
    .min(1)
    .openapi({ param: { name: "registryId", in: "path" }, example: "clx2def" }),
});

const ImageParamSchema = AccountParamSchema.extend({
  imageId: z
    .string()
    .min(1)
    .openapi({ param: { name: "imageId", in: "path" }, example: "clx3ghi" }),
});

const RegistrySchema = z
  .object({
    id: z.string(),
    accountId: z.string(),
    name: z.string().openapi({ example: "main" }),
    host: z.string().openapi({ example: "ghcr.io" }),
    repositoryPrefix: z.string().nullable().openapi({ example: "my-org" }),
    hasCredential: z.boolean().openapi({
      description:
        "True when a pull credential is stored. The credential is never returned.",
    }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("AccountRegistry");

const UpdateRegistryCredentialBodySchema = z
  .object({
    credential: z.string().min(1).nullable().openapi({
      description:
        "The new read-only pull credential, or null to clear it. Write-only.",
    }),
  })
  .openapi("UpdateAccountRegistryCredentialBody");

const CreateRegistryBodySchema = z
  .object({
    name: z.string().min(1).max(100).openapi({ example: "main" }),
    host: z.string().min(1).max(253).openapi({ example: "ghcr.io" }),
    repositoryPrefix: z.string().min(1).nullish().openapi({
      description:
        "When set, images registered against this registry must live under this repository path.",
      example: "my-org",
    }),
    credential: z.string().min(1).nullish().openapi({
      description:
        'Write-only read-only pull credential as "user:secret" (a bare secret uses a fixed user). Encrypted at rest, never returned.',
    }),
  })
  .openapi("CreateAccountRegistryBody");

const ImageSchema = z
  .object({
    id: z.string(),
    accountId: z.string(),
    registryId: z.string(),
    repository: z.string().openapi({ example: "my-org/agent" }),
    tag: z.string().openapi({ example: "1.2.3" }),
    digest: z
      .string()
      .nullable()
      .openapi({
        description:
          "Digest the tag resolved to at registration or re-resolve.",
        example: `sha256:${"a".repeat(64)}`,
      }),
    resolvedAt: z.string().nullable(),
    scanStatus: z.string().openapi({ example: "not_scanned" }),
    platformBaseVersion: z.string().nullable().openapi({
      description:
        "Platform base version read from the image, when readable; lets the UI flag drift.",
    }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("AccountImage");

const RegisterImageBodySchema = z
  .object({
    registryId: z.string().min(1),
    repository: z.string().min(1).openapi({ example: "my-org/agent" }),
    tag: z.string().min(1).openapi({ example: "1.2.3" }),
  })
  .openapi("RegisterAccountImageBody");

// ─── Routes ───────────────────────────────────────────────────────────────────

const createRegistryRoute = createRoute({
  method: "post",
  path: "/accounts/{accountId}/registries",
  tags: ["accounts"],
  summary: "Add a registry to an account",
  description:
    "Admin-only. The optional pull credential is encrypted at rest and never returned.",
  request: {
    params: AccountParamSchema,
    body: {
      content: { "application/json": { schema: CreateRegistryBodySchema } },
    },
  },
  responses: {
    201: {
      description: "Registry created",
      content: { "application/json": { schema: RegistrySchema } },
    },
    400: { description: "Bad request", ...jsonError },
    409: { description: "A registry with that name exists", ...jsonError },
    ...errorResponses,
  },
});

const listRegistriesRoute = createRoute({
  method: "get",
  path: "/accounts/{accountId}/registries",
  tags: ["accounts"],
  summary: "List an account's registries",
  description: "Admin or platform.read/platform.ops.",
  request: { params: AccountParamSchema },
  responses: {
    200: {
      description: "Registries",
      content: {
        "application/json": {
          schema: z.object({ registries: z.array(RegistrySchema) }),
        },
      },
    },
    ...errorResponses,
  },
});

const deleteRegistryRoute = createRoute({
  method: "delete",
  path: "/accounts/{accountId}/registries/{registryId}",
  tags: ["accounts"],
  summary: "Delete a registry",
  description: "Admin-only. Refused (409) while the registry has images.",
  request: { params: RegistryParamSchema },
  responses: {
    204: { description: "Deleted" },
    409: { description: "Registry still has images", ...jsonError },
    ...errorResponses,
  },
});

const updateRegistryCredentialRoute = createRoute({
  method: "put",
  path: "/accounts/{accountId}/registries/{registryId}/credential",
  tags: ["accounts"],
  summary: "Replace or clear a registry's pull credential",
  description:
    "Admin-only. The credential is encrypted at rest and never returned; null clears it. Agents pick up the change on their next reconcile.",
  request: {
    params: RegistryParamSchema,
    body: {
      content: {
        "application/json": { schema: UpdateRegistryCredentialBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Registry with its updated credential flag",
      content: { "application/json": { schema: RegistrySchema } },
    },
    400: { description: "Bad request", ...jsonError },
    ...errorResponses,
  },
});

const registerImageRoute = createRoute({
  method: "post",
  path: "/accounts/{accountId}/images",
  tags: ["accounts"],
  summary: "Register an image",
  description:
    "Admin-only. Resolves the tag to a digest through the registry client and stores the digest with the entered tag. The registry must be on the account's list (404 otherwise) and the repository under its prefix (422). Nothing is stored when resolution fails (422 for an unknown image or rejected credential, 502 when the registry is unreachable).",
  request: {
    params: AccountParamSchema,
    body: {
      content: { "application/json": { schema: RegisterImageBodySchema } },
    },
  },
  responses: {
    201: {
      description: "Image registered",
      content: { "application/json": { schema: ImageSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    409: { description: "Image already registered", ...jsonError },
    422: { description: "Image could not be resolved", ...jsonError },
    502: { description: "Registry unavailable", ...jsonError },
    ...errorResponses,
  },
});

const listImagesRoute = createRoute({
  method: "get",
  path: "/accounts/{accountId}/images",
  tags: ["accounts"],
  summary: "List an account's images",
  description: "Admin or platform.read/platform.ops.",
  request: { params: AccountParamSchema },
  responses: {
    200: {
      description: "Images",
      content: {
        "application/json": {
          schema: z.object({ images: z.array(ImageSchema) }),
        },
      },
    },
    ...errorResponses,
  },
});

const getImageRoute = createRoute({
  method: "get",
  path: "/accounts/{accountId}/images/{imageId}",
  tags: ["accounts"],
  summary: "Get an image",
  description: "Admin or platform.read/platform.ops.",
  request: { params: ImageParamSchema },
  responses: {
    200: {
      description: "Image",
      content: { "application/json": { schema: ImageSchema } },
    },
    ...errorResponses,
  },
});

const deleteImageRoute = createRoute({
  method: "delete",
  path: "/accounts/{accountId}/images/{imageId}",
  tags: ["accounts"],
  summary: "Delete an image",
  description: "Admin-only. Refused (409) while an agent uses the image.",
  request: { params: ImageParamSchema },
  responses: {
    204: { description: "Deleted" },
    409: { description: "Image is assigned to an agent", ...jsonError },
    ...errorResponses,
  },
});

const reResolveImageRoute = createRoute({
  method: "post",
  path: "/accounts/{accountId}/images/{imageId}/re-resolve",
  tags: ["accounts"],
  summary: "Re-resolve an image's tag",
  description:
    "Admin-only. Resolves the stored tag again and records the new digest, resolution time and platform base version (when readable). The stored image is unchanged when resolution fails.",
  request: { params: ImageParamSchema },
  responses: {
    200: {
      description: "Image with the fresh digest",
      content: { "application/json": { schema: ImageSchema } },
    },
    422: { description: "Image could not be resolved", ...jsonError },
    502: { description: "Registry unavailable", ...jsonError },
    ...errorResponses,
  },
});

// ─── Serializers ──────────────────────────────────────────────────────────────

// Explicit field copies: a new column on a row never leaks into a response.
function serializeRegistry(r: AccountRegistryView) {
  return {
    id: r.id,
    accountId: r.accountId,
    name: r.name,
    host: r.host,
    repositoryPrefix: r.repositoryPrefix,
    hasCredential: r.hasCredential,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

function serializeImage(i: AccountImageView) {
  return {
    id: i.id,
    accountId: i.accountId,
    registryId: i.registryId,
    repository: i.repository,
    tag: i.tag,
    digest: i.digest,
    resolvedAt: i.resolvedAt ? i.resolvedAt.toISOString() : null,
    scanStatus: i.scanStatus,
    platformBaseVersion: i.platformBaseVersion,
    createdAt: i.createdAt.toISOString(),
    updatedAt: i.updatedAt.toISOString(),
  };
}

// ─── App ──────────────────────────────────────────────────────────────────────

export function createAccountImagesApp(
  deps: AccountImagesApiDeps,
): OpenAPIHono<AdminAuthEnv> {
  const { registries, images, registration } = deps;

  const app = new OpenAPIHono<AdminAuthEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        const message = result.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join(", ");
        return c.json({ error: message }, 400);
      }
    },
  });

  app.onError((err, c) => {
    if (err instanceof ApiError && err.statusCode < 503) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 409 | 422 | 502,
      );
    }
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message }, err.status as 400 | 415);
    }
    // Message only: never the error object, which could carry request data.
    console.error(
      "[account-images-api] unhandled error:",
      err instanceof Error ? err.name : "unknown",
    );
    return c.json({ error: "Internal server error" }, 500);
  });

  // "/accounts/*" also matches the bare "/accounts" path in Hono.
  app.use(
    "/accounts/*",
    createAdminAuthFactory({
      sessionSecret: deps.sessionSecret,
      agentTokenService: deps.agentTokenService,
      adminApiKeys: deps.adminApiKeys,
      isAdminSession: deps.isAdminSession,
    })(),
  );

  const requireAdmin = (c: { get: (k: "isAdmin") => unknown }) => {
    if (c.get("isAdmin") !== true) {
      throw new ForbiddenError("Admin access required");
    }
  };

  app.openapi(createRegistryRoute, async (c) => {
    requireAdmin(c);
    const { accountId } = c.req.valid("param");
    const body = c.req.valid("json");
    const registry = await registries.create(accountId, body);
    stageConfigAudit(
      c,
      {
        keys: body.credential ? ["credential"] : [],
        label: registry.name,
      },
      { targetId: registry.id },
    );
    return c.json(serializeRegistry(registry), 201);
  });

  app.openapi(listRegistriesRoute, async (c) => {
    requireAdminOrPlatformReader(c);
    const list = await registries.list(c.req.valid("param").accountId);
    return c.json({ registries: list.map(serializeRegistry) }, 200);
  });

  app.openapi(deleteRegistryRoute, async (c) => {
    requireAdmin(c);
    const { accountId, registryId } = c.req.valid("param");
    await registries.delete(accountId, registryId);
    return c.body(null, 204);
  });

  app.openapi(updateRegistryCredentialRoute, async (c) => {
    requireAdmin(c);
    const { accountId, registryId } = c.req.valid("param");
    const { credential } = c.req.valid("json");
    const registry = await registries.updateCredential(
      accountId,
      registryId,
      credential,
    );
    stageConfigAudit(
      c,
      { keys: credential ? ["credential"] : [], label: registry.name },
      { targetId: registry.id },
    );
    return c.json(serializeRegistry(registry), 200);
  });

  app.openapi(registerImageRoute, async (c) => {
    requireAdmin(c);
    const { accountId } = c.req.valid("param");
    const body = c.req.valid("json");
    const image = await registration.register(accountId, body);
    stageConfigAudit(
      c,
      { label: `${image.repository}:${image.tag}` },
      { targetId: image.id },
    );
    return c.json(serializeImage(image), 201);
  });

  app.openapi(listImagesRoute, async (c) => {
    requireAdminOrPlatformReader(c);
    const list = await images.list(c.req.valid("param").accountId);
    return c.json({ images: list.map(serializeImage) }, 200);
  });

  app.openapi(getImageRoute, async (c) => {
    requireAdminOrPlatformReader(c);
    const { accountId, imageId } = c.req.valid("param");
    return c.json(serializeImage(await images.get(accountId, imageId)), 200);
  });

  app.openapi(deleteImageRoute, async (c) => {
    requireAdmin(c);
    const { accountId, imageId } = c.req.valid("param");
    await images.delete(accountId, imageId);
    return c.body(null, 204);
  });

  app.openapi(reResolveImageRoute, async (c) => {
    requireAdmin(c);
    const { accountId, imageId } = c.req.valid("param");
    const image = await registration.reResolve(accountId, imageId);
    return c.json(serializeImage(image), 200);
  });

  return app;
}
