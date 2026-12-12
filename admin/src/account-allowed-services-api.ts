/**
 * admin/src/account-allowed-services-api.ts
 * Account-scoped service allowlist API (AENV-2.3):
 *   GET    /accounts/{accountId}/allowed-services              list entries
 *   POST   /accounts/{accountId}/allowed-services              add by reference
 *   DELETE /accounts/{accountId}/allowed-services/{id}         remove an entry
 *   GET    /accounts/{accountId}/allowed-services/suggestions  common images
 * Auth: reads need admin or platform.read/platform.ops; writes need admin.
 * Suggestions are a static list and change no state.
 */

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import {
  type AllowedServiceAdder,
  SUGGESTED_SERVICES,
} from "./account-allowed-services.ts";
import type { AccountServiceAllowlist } from "./account-service-allowlist.ts";
import type { IsAdminSession } from "./admin-session.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import {
  type AdminApiKey,
  type AdminAuthEnv,
  createAdminAuthFactory,
  requireAdminOrPlatformReader,
} from "./api-auth.ts";
import { ApiError, ForbiddenError } from "./errors.ts";
import { ErrorSchema } from "./openapi-schemas.ts";

interface AccountAllowedServicesApiDeps {
  allowlist: Pick<AccountServiceAllowlist, "list" | "remove">;
  adder: Pick<AllowedServiceAdder, "add">;
  sessionSecret: string;
  adminApiKeys?: Map<string, AdminApiKey>;
  /** Re-derives the session admin flag from the allow-list per request. */
  isAdminSession?: IsAdminSession;
  agentTokenService: Pick<AgentTokenService, "validate">;
}

const AccountParamSchema = z.object({
  accountId: z
    .string()
    .min(1)
    .openapi({ param: { name: "accountId", in: "path" } }),
});

const EntryParamSchema = AccountParamSchema.extend({
  id: z
    .string()
    .min(1)
    .openapi({ param: { name: "id", in: "path" } }),
});

const AllowedServiceSchema = z
  .object({
    id: z.string(),
    accountId: z.string(),
    registryId: z.string(),
    repository: z.string().openapi({ example: "postgres" }),
    tag: z.string().openapi({ example: "16" }),
    digest: z.string().openapi({ example: "sha256:0123abcd" }),
    scanStatus: z.string().openapi({ example: "not_scanned" }),
    approvedAt: z.string().datetime(),
    approvedBy: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("AllowedService");

const AllowedServiceListSchema = z
  .object({ entries: z.array(AllowedServiceSchema) })
  .openapi("AllowedServiceList");

const AddAllowedServiceBodySchema = z
  .object({
    registryId: z.string().min(1),
    repository: z.string().min(1).openapi({ example: "postgres" }),
    tag: z.string().min(1).openapi({ example: "16" }),
  })
  .openapi("AddAllowedServiceBody");

const SuggestedServiceSchema = z
  .object({
    name: z.string().openapi({ example: "Postgres" }),
    registryHost: z.string().openapi({ example: "docker.io" }),
    repository: z.string().openapi({ example: "postgres" }),
    tag: z.string().openapi({ example: "16" }),
  })
  .openapi("SuggestedService");

const SuggestedServiceListSchema = z
  .object({ suggestions: z.array(SuggestedServiceSchema) })
  .openapi("SuggestedServiceList");

const jsonError = { content: { "application/json": { schema: ErrorSchema } } };

const errorResponses = {
  401: { description: "Unauthorized", ...jsonError },
  403: { description: "Forbidden", ...jsonError },
};

const listRoute = createRoute({
  method: "get",
  path: "/accounts/{accountId}/allowed-services",
  tags: ["accounts"],
  summary: "List the account's allowed service images",
  description:
    "Admin or platform.read/platform.ops. Each entry records the tag as entered and the digest it resolved to; services run at that digest.",
  request: { params: AccountParamSchema },
  responses: {
    200: {
      description: "Allowlist entries",
      content: { "application/json": { schema: AllowedServiceListSchema } },
    },
    ...errorResponses,
  },
});

const addRoute = createRoute({
  method: "post",
  path: "/accounts/{accountId}/allowed-services",
  tags: ["accounts"],
  summary: "Add an allowed service image by reference",
  description:
    "Admin-only. Resolves the digest of registryId/repository:tag through the registry (the registry must already be on the account) and stores it with scanStatus not_scanned. 404 when the registry or image is not found, 409 for a duplicate (repository, digest), 422 for an unsupported registry, 502 when the registry fails.",
  request: {
    params: AccountParamSchema,
    body: {
      content: { "application/json": { schema: AddAllowedServiceBodySchema } },
    },
  },
  responses: {
    201: {
      description: "Entry added",
      content: { "application/json": { schema: AllowedServiceSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    404: { description: "Registry or image not found", ...jsonError },
    409: { description: "Entry already on the allowlist", ...jsonError },
    422: { description: "Unsupported registry", ...jsonError },
    502: { description: "Registry request failed", ...jsonError },
    ...errorResponses,
  },
});

const removeRoute = createRoute({
  method: "delete",
  path: "/accounts/{accountId}/allowed-services/{id}",
  tags: ["accounts"],
  summary: "Remove an allowed service image",
  description:
    "Admin-only. 409 when an agent's services still refer to the entry, naming the agents.",
  request: { params: EntryParamSchema },
  responses: {
    204: { description: "Entry removed" },
    404: { description: "Entry not found", ...jsonError },
    409: { description: "Entry in use by an agent", ...jsonError },
    ...errorResponses,
  },
});

const suggestionsRoute = createRoute({
  method: "get",
  path: "/accounts/{accountId}/allowed-services/suggestions",
  tags: ["accounts"],
  summary: "Suggest common service images",
  description:
    "Admin or platform.read/platform.ops. A static list of common images (Postgres, Redis, MySQL, MongoDB, RabbitMQ). Approves nothing and changes no state.",
  request: { params: AccountParamSchema },
  responses: {
    200: {
      description: "Suggestions",
      content: {
        "application/json": { schema: SuggestedServiceListSchema },
      },
    },
    ...errorResponses,
  },
});

export function createAccountAllowedServicesApp(
  deps: AccountAllowedServicesApiDeps,
): OpenAPIHono<AdminAuthEnv> {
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
    if (err instanceof ApiError && err.statusCode < 500) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 409 | 422,
      );
    }
    if (err instanceof ApiError && err.statusCode === 502) {
      return c.json({ error: err.message }, 502);
    }
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message }, err.status as 400 | 415);
    }
    console.error("[account-allowed-services-api] unhandled error:", err);
    return c.json({ error: "Internal server error" }, 500);
  });

  app.use(
    "/accounts/:accountId/allowed-services",
    createAdminAuthFactory({
      sessionSecret: deps.sessionSecret,
      agentTokenService: deps.agentTokenService,
      adminApiKeys: deps.adminApiKeys,
      isAdminSession: deps.isAdminSession,
    })(),
  );
  app.use(
    "/accounts/:accountId/allowed-services/*",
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

  const toJson = (e: Awaited<ReturnType<typeof deps.adder.add>>) => ({
    ...e,
    approvedAt: e.approvedAt.toISOString(),
    createdAt: e.createdAt.toISOString(),
    updatedAt: e.updatedAt.toISOString(),
  });

  app.openapi(listRoute, async (c) => {
    requireAdminOrPlatformReader(c);
    const { accountId } = c.req.valid("param");
    const entries = await deps.allowlist.list(accountId);
    return c.json({ entries: entries.map(toJson) }, 200);
  });

  app.openapi(suggestionsRoute, async (c) => {
    requireAdminOrPlatformReader(c);
    return c.json(
      { suggestions: SUGGESTED_SERVICES.map((s) => ({ ...s })) },
      200,
    );
  });

  app.openapi(addRoute, async (c) => {
    requireAdmin(c);
    const { accountId } = c.req.valid("param");
    const body = c.req.valid("json");
    const entry = await deps.adder.add(accountId, {
      ...body,
      approvedBy: c.get("caller")?.name ?? null,
    });
    return c.json(toJson(entry), 201);
  });

  app.openapi(removeRoute, async (c) => {
    requireAdmin(c);
    const { accountId, id } = c.req.valid("param");
    await deps.allowlist.remove(accountId, id);
    return c.body(null, 204);
  });

  return app;
}
