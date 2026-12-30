/**
 * admin/src/agent-templates-api.ts
 * /templates API (ATP-1.3): list, read, create/replace and delete agent
 * templates and their items.
 *
 * Auth: platform admins (admin key or admin session) manage every account's
 * templates (templates are per account; there is no deployment-wide one). An account owner session (resolved through
 * the caller-scope resolver, never from the request) manages only that
 * account's templates, like the Settings > Templates page. Every other caller
 * (agent keys, platform.* keys, account members, users without an account)
 * gets 403.
 */

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { createAccountIdFromScope } from "./account-agent-create.ts";
import type { IsAdminSession } from "./admin-session.ts";
import type {
  AgentTemplateService,
  TemplateActor,
  TemplateView,
} from "./agent-templates.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import {
  type AdminApiKey,
  type AdminAuthEnv,
  createAdminAuthFactory,
} from "./api-auth.ts";
import { stageConfigAudit } from "./audit-config-detail.ts";
import type { CallerScopeResolver } from "./caller-scope.ts";
import { ApiError, ForbiddenError, NotFoundError } from "./errors.ts";
import {
  AgentTemplateSchema,
  AgentTemplatesListSchema,
  ErrorSchema,
  ListTemplatesQuerySchema,
  PutTemplateBodySchema,
  TemplateIdParamSchema,
  TemplateItemInputSchema,
  TemplateItemKeyQuerySchema,
} from "./openapi-schemas.ts";

export interface AgentTemplatesApiDeps {
  templateService: Pick<
    AgentTemplateService,
    "list" | "get" | "replace" | "putItem" | "deleteItem" | "delete"
  >;
  /**
   * Moves a stored template credential into an account secret. Optional
   * (additive); absent, its routes answer 404.
   */
  secretMoves?: Pick<
    AgentTemplateService,
    "secretMoveInventory" | "moveItemToSecret"
  >;
  callerScopeResolver: CallerScopeResolver;
  sessionSecret: string;
  adminApiKeys?: Map<string, AdminApiKey>;
  /** Re-derives the session admin flag from the allow-list per request. */
  isAdminSession?: IsAdminSession;
  agentTokenService: Pick<AgentTokenService, "validate">;
}

const jsonError = { content: { "application/json": { schema: ErrorSchema } } };

const errorResponses = {
  401: { description: "Unauthorized", ...jsonError },
  403: {
    description:
      "Forbidden (caller is not an account owner, or names another account)",
    ...jsonError,
  },
  404: {
    description: "Template not found (or not in the caller's account)",
    ...jsonError,
  },
};

const templateResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: AgentTemplateSchema } },
});

const listTemplatesRoute = createRoute({
  method: "get",
  path: "/templates",
  tags: ["templates"],
  summary: "List agent templates",
  description:
    "Platform admins see every template (optionally narrowed by `accountId` / `specialty`); account callers see only their account's. Secret env values are masked as `***`.",
  request: { query: ListTemplatesQuerySchema },
  responses: {
    200: {
      description: "Templates",
      content: { "application/json": { schema: AgentTemplatesListSchema } },
    },
    ...errorResponses,
  },
});

const getTemplateRoute = createRoute({
  method: "get",
  path: "/templates/{id}",
  tags: ["templates"],
  summary: "Get an agent template",
  description:
    "Returns the template with its items. Secret env values are masked as `***`; non-secret ones are returned in clear.",
  request: { params: TemplateIdParamSchema },
  responses: { 200: templateResponse("Template"), ...errorResponses },
});

const putTemplateRoute = createRoute({
  method: "put",
  path: "/templates",
  tags: ["templates"],
  summary: "Create or replace an agent template",
  description:
    'Creates the template for the (accountId, specialty) scope, or replaces the items of the existing one (201 / 200). Account callers may only write their own account (403 otherwise); platform admins must name an account (templates are per account, there is no deployment-wide template). 422 for a missing or unknown account, an unknown specialty, a new or changed env item under a denylisted key (names managed elsewhere, such as stored tokens and model sign-in values, and the task-store URL/token), an invalid item payload, a cron item without a name key, a marketplace item with an invalid name, source or ref (same messages as POST /agents/:id/marketplaces), or a duplicate (kind, key). Env values are encrypted at rest; a secret env item sent as `"***"` keeps its stored value.',
  request: {
    body: {
      content: { "application/json": { schema: PutTemplateBodySchema } },
    },
  },
  responses: {
    200: templateResponse("Template replaced"),
    201: templateResponse("Template created"),
    400: { description: "Bad request", ...jsonError },
    422: { description: "Validation failed", ...jsonError },
    ...errorResponses,
  },
});

const deleteTemplateRoute = createRoute({
  method: "delete",
  path: "/templates/{id}",
  tags: ["templates"],
  summary: "Delete an agent template",
  description: "Deletes the template and all of its items.",
  request: { params: TemplateIdParamSchema },
  responses: {
    204: { description: "Template deleted" },
    ...errorResponses,
  },
});

const putItemRoute = createRoute({
  method: "put",
  path: "/templates/{id}/items",
  tags: ["templates"],
  summary: "Add or replace a template item",
  description:
    "Upserts one item by (kind, key) without touching the others. Same validation as PUT /templates (422).",
  request: {
    params: TemplateIdParamSchema,
    body: {
      content: { "application/json": { schema: TemplateItemInputSchema } },
    },
  },
  responses: {
    200: templateResponse("Template with the item applied"),
    400: { description: "Bad request", ...jsonError },
    422: { description: "Validation failed", ...jsonError },
    ...errorResponses,
  },
});

const deleteItemRoute = createRoute({
  method: "delete",
  path: "/templates/{id}/items",
  tags: ["templates"],
  summary: "Remove a template item",
  description:
    "Removes the item identified by the `kind` and `key` query params (a query rather than a path segment because plugin and tool keys can contain `/`). 404 when it does not exist.",
  request: { params: TemplateIdParamSchema, query: TemplateItemKeyQuerySchema },
  responses: {
    204: { description: "Item removed" },
    ...errorResponses,
  },
});

const TemplateSecretMoveKindSchema = z.enum([
  "env",
  "credentialRoute",
  "mcpServer",
]);

const TemplateSecretMoveItemSchema = z
  .object({
    kind: TemplateSecretMoveKindSchema,
    key: z.string(),
    header: z.string().optional(),
    upstream: z.string().optional(),
    state: z.enum(["to_move", "stays"]),
    reason: z.string().optional(),
    credentialLike: z.boolean().optional(),
  })
  .openapi("TemplateSecretMoveItem");

const TemplateSecretMoveBodySchema = z
  .object({
    kind: TemplateSecretMoveKindSchema,
    key: z.string().min(1),
    header: z.string().min(1).optional(),
    secretName: z.string().optional(),
    scheme: z.string().min(1).optional(),
  })
  .strict()
  .openapi("TemplateSecretMoveBody");

const TemplateSecretMoveResultSchema = z
  .object({
    kind: TemplateSecretMoveKindSchema,
    key: z.string(),
    header: z.string().optional(),
    secretName: z.string(),
    reused: z.boolean(),
  })
  .openapi("TemplateSecretMoveResult");

const listSecretMovesRoute = createRoute({
  method: "get",
  path: "/templates/{id}/secret-moves",
  tags: ["templates"],
  summary: "List the credentials a template stores",
  description:
    "Admin or the account owner. Env items, credential route literals and MCP server credentials by name; never a value.",
  request: { params: TemplateIdParamSchema },
  responses: {
    200: {
      description: "Stored credentials",
      content: {
        "application/json": {
          schema: z.object({ items: z.array(TemplateSecretMoveItemSchema) }),
        },
      },
    },
    ...errorResponses,
  },
});

const moveSecretRoute = createRoute({
  method: "post",
  path: "/templates/{id}/secret-moves",
  tags: ["templates"],
  summary: "Move a template credential into an account secret",
  description:
    "Admin or the account owner. Server-side: no value is read back. The item then references the account secret (an env item is replaced by an exposed attachment to the template) and following agents change at once. 409 when an existing secret of the name holds another value.",
  request: {
    params: TemplateIdParamSchema,
    body: {
      content: {
        "application/json": { schema: TemplateSecretMoveBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Moved",
      content: {
        "application/json": { schema: TemplateSecretMoveResultSchema },
      },
    },
    400: { description: "Bad request", ...jsonError },
    409: { description: "A different value is in the way", ...jsonError },
    422: { description: "Cannot be moved", ...jsonError },
    ...errorResponses,
  },
});

function serialize(t: TemplateView) {
  return {
    id: t.id,
    accountId: t.accountId,
    specialty: t.specialty,
    items: t.items.map((i) => ({
      kind: i.kind,
      key: i.key,
      payload: i.payload,
      updatedAt: i.updatedAt.toISOString(),
      ...(i.managedBy ? { managedBy: i.managedBy } : {}),
    })),
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

export function createAgentTemplatesApp(
  deps: AgentTemplatesApiDeps,
): OpenAPIHono<AdminAuthEnv> {
  const { templateService, callerScopeResolver } = deps;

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
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message }, err.status as 400 | 415);
    }
    console.error("[agent-templates-api] unhandled error:", err);
    return c.json({ error: "Internal server error" }, 500);
  });

  // "/templates/*" also matches the bare "/templates" path in Hono.
  app.use(
    "/templates/*",
    createAdminAuthFactory({
      sessionSecret: deps.sessionSecret,
      agentTokenService: deps.agentTokenService,
      adminApiKeys: deps.adminApiKeys,
      isAdminSession: deps.isAdminSession,
    })({ callerScopeResolver }),
  );

  async function resolveActor(c: {
    get: {
      (k: "isAdmin"): boolean;
      (k: "callerEmail"): string | undefined;
    };
  }): Promise<TemplateActor> {
    if (c.get("isAdmin") === true) return { kind: "admin" };
    const email = c.get("callerEmail");
    // Owners only (members use agents, they do not manage account settings):
    // the same rule as agent creation.
    const accountId =
      email === undefined
        ? null
        : createAccountIdFromScope(await callerScopeResolver(email, false));
    if (accountId === null) {
      throw new ForbiddenError("Admin or account owner access required");
    }
    return { kind: "account", accountId };
  }

  app.openapi(listTemplatesRoute, async (c) => {
    const actor = await resolveActor(c);
    const templates = await templateService.list(actor, c.req.valid("query"));
    return c.json({ templates: templates.map(serialize) }, 200);
  });

  app.openapi(getTemplateRoute, async (c) => {
    const actor = await resolveActor(c);
    const t = await templateService.get(actor, c.req.valid("param").id);
    return c.json(serialize(t), 200);
  });

  app.openapi(putTemplateRoute, async (c) => {
    const actor = await resolveActor(c);
    const body = c.req.valid("json");
    const { template, created } = await templateService.replace(
      actor,
      {
        ...(body.accountId !== undefined ? { accountId: body.accountId } : {}),
        ...(body.specialty !== undefined ? { specialty: body.specialty } : {}),
      },
      body.items,
    );
    stageConfigAudit(
      c,
      {
        keys: [...new Set(body.items.map((i) => i.kind))],
        ids: body.items.map((i) => i.key),
        changed: { specialty: template.specialty ?? null },
        rotated: template.rotated,
      },
      { targetId: template.id },
    );
    return c.json(serialize(template), created ? 201 : 200);
  });

  app.openapi(deleteTemplateRoute, async (c) => {
    const actor = await resolveActor(c);
    await templateService.delete(actor, c.req.valid("param").id);
    return c.body(null, 204);
  });

  app.openapi(putItemRoute, async (c) => {
    const actor = await resolveActor(c);
    const item = c.req.valid("json");
    const t = await templateService.putItem(
      actor,
      c.req.valid("param").id,
      item,
    );
    stageConfigAudit(c, {
      keys: [item.kind],
      ids: [item.key],
      rotated: t.rotated,
    });
    return c.json(serialize(t), 200);
  });

  app.openapi(deleteItemRoute, async (c) => {
    const actor = await resolveActor(c);
    const { kind, key } = c.req.valid("query");
    await templateService.deleteItem(actor, c.req.valid("param").id, kind, key);
    stageConfigAudit(c, { keys: [kind], ids: [key] });
    return c.body(null, 204);
  });

  const moveService = () => {
    if (!deps.secretMoves) {
      throw new NotFoundError("moving secrets is not available");
    }
    return deps.secretMoves;
  };

  app.openapi(listSecretMovesRoute, async (c) => {
    const actor = await resolveActor(c);
    const items = await moveService().secretMoveInventory(
      actor,
      c.req.valid("param").id,
    );
    return c.json({ items }, 200);
  });

  app.openapi(moveSecretRoute, async (c) => {
    const actor = await resolveActor(c);
    const { id } = c.req.valid("param");
    const result = await moveService().moveItemToSecret(
      actor,
      id,
      c.req.valid("json"),
    );
    stageConfigAudit(
      c,
      {
        label: result.key,
        ids: [result.kind, ...(result.header ? [result.header] : [])],
        changed: { secretName: result.secretName },
      },
      { targetId: id },
    );
    return c.json(result, 200);
  });

  return app;
}
