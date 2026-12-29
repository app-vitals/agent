/**
 * admin/src/secrets-api.ts
 * Secret store API (admin/src/secret-store.ts). No route returns a value.
 *
 * Account secrets, scoped by the account in the path:
 *   GET/POST      /accounts/{accountId}/secrets
 *   GET/PUT/DELETE /accounts/{accountId}/secrets/{secretId}
 *   POST          /accounts/{accountId}/secrets/{secretId}/attachments
 *   PATCH/DELETE  /accounts/{accountId}/secrets/{secretId}/attachments/{attachmentId}
 * Reads: admin, platform.read/platform.ops, or the owner of the account.
 * Writes, attachments and delivery: admin, or the owner of the account
 * (browser session). Members, other owners, platform keys and agent tokens
 * are refused.
 *
 * An agent's own secrets:
 *   GET           /agents/{id}/secrets   (own secrets and the effective list)
 *   PUT/DELETE    /agents/{id}/secrets/{name}
 *   PUT           /agents/{id}/model-sign-in   (model-sign-in-service.ts)
 *   GET/POST      /agents/{id}/secret-moves    (secret-moves.ts)
 * Reads: anyone the agent auth admits for the agent. Writes: admin, the owner
 * of the agent's account, or a member of the agent (scopeCanConfigureAgent in
 * the auth middleware). Agent tokens and agent-scoped keys of any kind, and
 * platform keys, are refused.
 *
 * Every write and attachment is audited (audit-actions-secrets.ts) with names,
 * ids and the delivery only. Validation and error messages never echo a value.
 */

import type { RoutePolicyRule } from "@app-vitals/agent-lib/route-policy";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import type { IsAdminSession } from "./admin-session.ts";
import type { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import {
  type AdminApiKey,
  type AdminAuthEnv,
  type AdminScope,
  createAdminAuthFactory,
  createOwnerAwareAuthFactory,
  isPlatformCaller,
  requireAccountConfigure,
} from "./api-auth.ts";
import { stageConfigAudit } from "./audit-config-detail.ts";
import {
  type CallerScopeResolver,
  scopeCanAdministerAgent,
} from "./caller-scope.ts";
import { ApiError, ForbiddenError, NotFoundError } from "./errors.ts";
import type { ModelSignInService } from "./model-sign-in-service.ts";
import {
  ErrorSchema,
  ModelSignInMethodSchema,
  TemplateSecretStatusSchema,
} from "./openapi-schemas.ts";
import type { SecretMoveService } from "./secret-moves.ts";
import type {
  AccountSecretAttachmentView,
  AccountSecretView,
  AgentSecretView,
  EffectiveSecret,
  SecretStoreService,
} from "./secret-store.ts";
import type { ToolsTokenPolicyRule } from "./tools-token-policy.ts";

export interface SecretsApiDeps {
  secrets: Pick<
    SecretStoreService,
    | "listAccountSecrets"
    | "getAccountSecret"
    | "createAccountSecret"
    | "replaceAccountSecretValue"
    | "deleteAccountSecret"
    | "attachAccountSecret"
    | "updateAttachmentDelivery"
    | "detachAccountSecret"
    | "listAgentSecrets"
    | "listEffectiveSecrets"
    | "setAgentSecret"
    | "deleteAgentSecret"
  >;
  /**
   * Which secrets the agent's template items need and which are missing.
   * Absent, the agent listing carries no `templateSecrets`.
   */
  templateSecrets?: Pick<AgentTemplateReconcileService, "secretStatus">;
  /** Saves the model sign-in setting; absent, its route answers 404. */
  modelSignIn?: Pick<ModelSignInService, "save">;
  /** Moves old credential copies into secrets; absent, its routes answer 404. */
  secretMoves?: Pick<SecretMoveService, "inventory" | "apply">;
  sessionSecret: string;
  adminApiKeys?: Map<string, AdminApiKey>;
  isAdminSession?: IsAdminSession;
  agentTokenService: Pick<AgentTokenService, "validate">;
  /**
   * Resolves a browser session's account and role. Absent, only admins (and
   * platform readers, for reads) are admitted.
   */
  callerScopeResolver?: CallerScopeResolver;
  /** The account an agent belongs to; lets owners and members reach agent routes. */
  getAgentAccountId?: (agentId: string) => Promise<string | null | undefined>;
  toolsTokenPolicy?: readonly ToolsTokenPolicyRule[];
  runtimeTokenPolicy?: readonly RoutePolicyRule[];
}

// ─── Schemas ──────────────────────────────────────────────────────────────────

const jsonError = { content: { "application/json": { schema: ErrorSchema } } };

const errorResponses = {
  401: { description: "Unauthorized", ...jsonError },
  403: { description: "Forbidden", ...jsonError },
  404: { description: "Not found", ...jsonError },
  503: {
    description: "No encryption key is configured (writes only)",
    ...jsonError,
  },
};

const DeliverySchema = z.enum(["broker", "exposed"]).openapi({
  description:
    "broker (default): the agent gets a placeholder and the credential broker adds the value; exposed: the value is in the agent's env. Platform-only names (chat and voice tokens) cannot be exposed.",
});

const AccountParamSchema = z.object({
  accountId: z
    .string()
    .min(1)
    .openapi({ param: { name: "accountId", in: "path" }, example: "clx1abc" }),
});

const SecretParamSchema = AccountParamSchema.extend({
  secretId: z
    .string()
    .min(1)
    .openapi({ param: { name: "secretId", in: "path" }, example: "clx2def" }),
});

const AttachmentParamSchema = SecretParamSchema.extend({
  attachmentId: z
    .string()
    .min(1)
    .openapi({
      param: { name: "attachmentId", in: "path" },
      example: "clx3ghi",
    }),
});

const AgentParamSchema = z.object({
  id: z
    .string()
    .min(1)
    .openapi({ param: { name: "id", in: "path" }, example: "clx4jkl" }),
});

const AgentSecretParamSchema = AgentParamSchema.extend({
  name: z
    .string()
    .min(1)
    .openapi({ param: { name: "name", in: "path" }, example: "WIDGET_TOKEN" }),
});

const ValueSchema = z.string().openapi({
  description: "Write-only. Encrypted at rest and never returned.",
});

const AccountSecretSchema = z
  .object({
    id: z.string(),
    accountId: z.string(),
    name: z.string().openapi({ example: "WIDGET_TOKEN" }),
    createdAt: z.string(),
    updatedAt: z.string().openapi({ description: "When the value changed." }),
    usage: z.object({
      agents: z.array(
        z.object({
          attachmentId: z.string(),
          agentId: z.string(),
          agentName: z.string(),
          delivery: DeliverySchema,
        }),
      ),
      templates: z.array(
        z.object({
          attachmentId: z.string(),
          templateId: z.string(),
          specialty: z.string().nullable(),
          delivery: DeliverySchema,
          agents: z.array(
            z.object({ agentId: z.string(), agentName: z.string() }),
          ),
        }),
      ),
    }),
  })
  .openapi("AccountSecret");

const AttachmentSchema = z
  .object({
    id: z.string(),
    secretId: z.string(),
    agentId: z.string().nullable(),
    templateId: z.string().nullable(),
    delivery: DeliverySchema,
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("AccountSecretAttachment");

const AgentSecretSchema = z
  .object({
    id: z.string(),
    agentId: z.string(),
    name: z.string().openapi({ example: "WIDGET_TOKEN" }),
    delivery: DeliverySchema,
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("AgentSecret");

const EffectiveSecretSchema = z
  .object({
    name: z.string(),
    source: z.enum(["agent", "account"]),
    via: z.enum(["agent", "template"]),
    delivery: DeliverySchema,
    secretId: z.string().optional(),
    attachmentId: z.string().optional(),
    agentSecretId: z.string().optional(),
    overrides: z.array(z.string()).optional(),
  })
  .openapi("EffectiveSecret");

const CreateAccountSecretBodySchema = z
  .object({
    name: z.string().openapi({
      description: "Upper-case env var name, unique in the account.",
      example: "WIDGET_TOKEN",
    }),
    value: ValueSchema,
  })
  .openapi("CreateAccountSecretBody");

const ReplaceSecretValueBodySchema = z
  .object({ value: ValueSchema })
  .openapi("ReplaceAccountSecretValueBody");

const AttachBodySchema = z
  .object({
    agentId: z.string().min(1).optional(),
    templateId: z.string().min(1).optional(),
    delivery: DeliverySchema.optional(),
  })
  .openapi("AttachAccountSecretBody");

const UpdateAttachmentBodySchema = z
  .object({ delivery: DeliverySchema })
  .openapi("UpdateAccountSecretAttachmentBody");

const SetAgentSecretBodySchema = z
  .object({
    value: ValueSchema.optional(),
    delivery: DeliverySchema.optional(),
  })
  .openapi("SetAgentSecretBody");

const SetModelSignInBodySchema = z
  .object({
    method: ModelSignInMethodSchema,
    value: z.string().optional(),
    baseUrl: z.string().optional(),
    secretId: z.string().optional(),
  })
  .openapi("SetModelSignInBody");

const ModelSignInSchema = z
  .object({
    method: ModelSignInMethodSchema,
    secretName: z.string().nullable(),
  })
  .openapi("ModelSignIn");

const SecretMoveKindSchema = z.enum(["env", "route", "mcpHeader"]);
const SecretMoveActionSchema = z.enum(["move", "rollback", "discard"]);
const SecretMoveScopeSchema = z.enum(["agent", "account"]);

const SecretMoveItemSchema = z
  .object({
    kind: z.enum(["env", "route", "mcpHeader", "runtimeCredential"]),
    key: z.string().openapi({
      description: "Env var, route, MCP server or record entry name.",
    }),
    header: z.string().optional(),
    upstream: z.string().optional(),
    state: z.enum(["to_move", "moved", "env_copy", "stays"]),
    reason: z.string().optional(),
    secretName: z.string().optional(),
    credentialLike: z.boolean().optional(),
  })
  .openapi("SecretMoveItem");

const SecretMoveBodySchema = z
  .object({
    action: SecretMoveActionSchema,
    kind: SecretMoveKindSchema,
    key: z.string().min(1),
    header: z.string().min(1).optional(),
    scope: SecretMoveScopeSchema.optional(),
    secretName: z.string().optional(),
    scheme: z.string().min(1).optional(),
  })
  .strict()
  .openapi("SecretMoveBody");

const SecretMoveResultSchema = z
  .object({
    action: SecretMoveActionSchema,
    kind: SecretMoveKindSchema,
    key: z.string(),
    header: z.string().optional(),
    secretName: z.string().optional(),
    scope: SecretMoveScopeSchema.optional(),
    reused: z.boolean().optional(),
  })
  .openapi("SecretMoveResult");

const DeleteQuerySchema = z.object({
  confirm: z
    .enum(["true", "false"])
    .optional()
    .openapi({
      param: { name: "confirm", in: "query" },
      description:
        "Required (true) to delete a secret agents or templates use.",
    }),
});

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { "application/json": { schema } },
});

const body = <T extends z.ZodType>(schema: T) => ({
  content: { "application/json": { schema } },
});

// ─── Routes ───────────────────────────────────────────────────────────────────

const OWNER = "Admin or the account owner.";
const READ = "Admin, platform.read/platform.ops, or the account owner.";

const listAccountSecretsRoute = createRoute({
  method: "get",
  path: "/accounts/{accountId}/secrets",
  tags: ["secrets"],
  summary: "List an account's secrets with their usage",
  description: `${READ} Names, timestamps and usage (agents attached directly, templates and the agents following them); never a value.`,
  request: { params: AccountParamSchema },
  responses: {
    200: json(
      z.object({ secrets: z.array(AccountSecretSchema) }),
      "Account secrets",
    ),
    ...errorResponses,
  },
});

const createAccountSecretRoute = createRoute({
  method: "post",
  path: "/accounts/{accountId}/secrets",
  tags: ["secrets"],
  summary: "Create an account secret",
  description: `${OWNER} The new secret is attached to no agent or template.`,
  request: {
    params: AccountParamSchema,
    body: body(CreateAccountSecretBodySchema),
  },
  responses: {
    201: json(AccountSecretSchema, "Secret created"),
    400: { description: "Bad request", ...jsonError },
    409: { description: "A secret with that name exists", ...jsonError },
    422: { description: "Invalid name or value", ...jsonError },
    ...errorResponses,
  },
});

const getAccountSecretRoute = createRoute({
  method: "get",
  path: "/accounts/{accountId}/secrets/{secretId}",
  tags: ["secrets"],
  summary: "Get an account secret and its usage",
  description: `${READ} Never a value.`,
  request: { params: SecretParamSchema },
  responses: {
    200: json(AccountSecretSchema, "Account secret"),
    ...errorResponses,
  },
});

const replaceAccountSecretRoute = createRoute({
  method: "put",
  path: "/accounts/{accountId}/secrets/{secretId}",
  tags: ["secrets"],
  summary: "Replace an account secret's value",
  description: `${OWNER} The name cannot be changed.`,
  request: {
    params: SecretParamSchema,
    body: body(ReplaceSecretValueBodySchema),
  },
  responses: {
    200: json(AccountSecretSchema, "Secret with its new change time"),
    400: { description: "Bad request", ...jsonError },
    422: { description: "Invalid value", ...jsonError },
    ...errorResponses,
  },
});

const deleteAccountSecretRoute = createRoute({
  method: "delete",
  path: "/accounts/{accountId}/secrets/{secretId}",
  tags: ["secrets"],
  summary: "Delete an account secret",
  description: `${OWNER} While agents or templates use it, refused (409, naming them) unless confirm=true; its attachments go with it.`,
  request: { params: SecretParamSchema, query: DeleteQuerySchema },
  responses: {
    204: { description: "Deleted" },
    409: { description: "In use; confirm required", ...jsonError },
    ...errorResponses,
  },
});

const attachRoute = createRoute({
  method: "post",
  path: "/accounts/{accountId}/secrets/{secretId}/attachments",
  tags: ["secrets"],
  summary: "Attach an account secret to an agent or a template",
  description: `${OWNER} Exactly one of agentId or templateId, in the same account. Delivery defaults to broker; exposing a platform-only name is refused (422).`,
  request: { params: SecretParamSchema, body: body(AttachBodySchema) },
  responses: {
    201: json(AttachmentSchema, "Attached"),
    400: { description: "Bad request", ...jsonError },
    409: { description: "Already attached to that target", ...jsonError },
    422: {
      description: "No or two targets, or delivery refused",
      ...jsonError,
    },
    ...errorResponses,
  },
});

const updateAttachmentRoute = createRoute({
  method: "patch",
  path: "/accounts/{accountId}/secrets/{secretId}/attachments/{attachmentId}",
  tags: ["secrets"],
  summary: "Change an attachment's delivery",
  description: `${OWNER} Exposing a platform-only name is refused (422).`,
  request: {
    params: AttachmentParamSchema,
    body: body(UpdateAttachmentBodySchema),
  },
  responses: {
    200: json(AttachmentSchema, "Attachment"),
    400: { description: "Bad request", ...jsonError },
    422: { description: "Delivery refused", ...jsonError },
    ...errorResponses,
  },
});

const detachRoute = createRoute({
  method: "delete",
  path: "/accounts/{accountId}/secrets/{secretId}/attachments/{attachmentId}",
  tags: ["secrets"],
  summary: "Detach an account secret",
  description: OWNER,
  request: { params: AttachmentParamSchema },
  responses: { 204: { description: "Detached" }, ...errorResponses },
});

const listAgentSecretsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/secrets",
  tags: ["secrets"],
  summary: "List an agent's secrets",
  description:
    "Anyone admitted to the agent. `secrets` are the agent's own; `effective` is what the agent receives (own secrets override account secrets of the same name; then direct attachments, the type template, the all-types template). `templateSecrets` lists what the items of the agent's template need (empty for a detached agent) and `incomplete` is true when one is missing. Never a value.",
  request: { params: AgentParamSchema },
  responses: {
    200: json(
      z.object({
        secrets: z.array(AgentSecretSchema),
        effective: z.array(EffectiveSecretSchema),
        templateSecrets: z.array(TemplateSecretStatusSchema).optional(),
        incomplete: z.boolean().optional(),
      }),
      "Agent secrets",
    ),
    ...errorResponses,
  },
});

const setAgentSecretRoute = createRoute({
  method: "put",
  path: "/agents/{id}/secrets/{name}",
  tags: ["secrets"],
  summary: "Create or replace one of an agent's own secrets",
  description:
    "Admin, the owner of the agent's account or a member of the agent; never an agent token. A create needs a value; a replace may change the value, the delivery or both. Exposing a platform-only name is refused (422).",
  request: {
    params: AgentSecretParamSchema,
    body: body(SetAgentSecretBodySchema),
  },
  responses: {
    200: json(AgentSecretSchema, "Agent secret"),
    400: { description: "Bad request", ...jsonError },
    409: { description: "Concurrent create of the same name", ...jsonError },
    422: { description: "Invalid name, value or delivery", ...jsonError },
    ...errorResponses,
  },
});

const deleteAgentSecretRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/secrets/{name}",
  tags: ["secrets"],
  summary: "Delete one of an agent's own secrets",
  description:
    "Admin, the owner of the agent's account or a member of the agent; never an agent token.",
  request: { params: AgentSecretParamSchema },
  responses: { 204: { description: "Deleted" }, ...errorResponses },
});

const setModelSignInRoute = createRoute({
  method: "put",
  path: "/agents/{id}/model-sign-in",
  tags: ["secrets"],
  summary: "Choose how an agent signs in to its model",
  description:
    "Admin, the owner of the agent's account or a member of the agent; never an agent token. Only an admin or the account owner may choose an account secret (`secretId`) or save while one is chosen. A pasted value is checked for its format (no live call) and stored as the agent's own exposed secret. Only the chosen method's credential is delivered. No value is returned.",
  request: {
    params: AgentParamSchema,
    body: body(SetModelSignInBodySchema),
  },
  responses: {
    200: json(ModelSignInSchema, "The stored choice"),
    400: { description: "Bad request", ...jsonError },
    409: {
      description: "An agent secret hides the account secret",
      ...jsonError,
    },
    422: { description: "Wrong value or method", ...jsonError },
    ...errorResponses,
  },
});

const listSecretMovesRoute = createRoute({
  method: "get",
  path: "/agents/{id}/secret-moves",
  tags: ["secrets"],
  summary: "List where an agent keeps credentials",
  description:
    "Anyone admitted to the agent. Env vars, credential route literals, stored MCP server credentials and runtime credential record entries, each with what can be done with it. Names and destinations only, never a value.",
  request: { params: AgentParamSchema },
  responses: {
    200: json(
      z.object({ items: z.array(SecretMoveItemSchema) }),
      "Credential locations",
    ),
    ...errorResponses,
  },
});

const applySecretMoveRoute = createRoute({
  method: "post",
  path: "/agents/{id}/secret-moves",
  tags: ["secrets"],
  summary: "Move, restore or discard one old credential copy",
  description:
    "Server-side: no value is read back. `move` creates or reuses an identical secret, uses it and keeps the old copy unused; `rollback` returns to the old copy; `discard` removes it once the secret is delivered. Env vars: whoever may configure the agent. Routes, MCP headers and `scope: account`: admin or the account owner. For an env var an explicit `scope: agent` lets them override a shared secret that holds a different value with the agent's own, unless a route, MCP server or the model sign-in of the agent uses it. Never an agent token.",
  request: { params: AgentParamSchema, body: body(SecretMoveBodySchema) },
  responses: {
    200: json(SecretMoveResultSchema, "Done"),
    400: { description: "Bad request", ...jsonError },
    409: { description: "Nothing to do, or a conflict", ...jsonError },
    422: { description: "Cannot be moved", ...jsonError },
    ...errorResponses,
  },
});

// ─── Serializers ──────────────────────────────────────────────────────────────

// Explicit field copies: a new column never leaks into a response.
function serializeAccountSecret(s: AccountSecretView) {
  return {
    id: s.id,
    accountId: s.accountId,
    name: s.name,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
    usage: {
      agents: s.usage.agents.map((a) => ({
        attachmentId: a.attachmentId,
        agentId: a.agentId,
        agentName: a.agentName,
        delivery: a.delivery,
      })),
      templates: s.usage.templates.map((t) => ({
        attachmentId: t.attachmentId,
        templateId: t.templateId,
        specialty: t.specialty,
        delivery: t.delivery,
        agents: t.agents.map((a) => ({
          agentId: a.agentId,
          agentName: a.agentName,
        })),
      })),
    },
  };
}

function serializeAttachment(a: AccountSecretAttachmentView) {
  return {
    id: a.id,
    secretId: a.secretId,
    agentId: a.agentId,
    templateId: a.templateId,
    delivery: a.delivery,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

function serializeAgentSecret(s: AgentSecretView) {
  return {
    id: s.id,
    agentId: s.agentId,
    name: s.name,
    delivery: s.delivery,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}

function serializeEffective(e: EffectiveSecret) {
  return {
    name: e.name,
    source: e.source,
    via: e.via,
    delivery: e.delivery,
    ...(e.secretId ? { secretId: e.secretId } : {}),
    ...(e.attachmentId ? { attachmentId: e.attachmentId } : {}),
    ...(e.agentSecretId ? { agentSecretId: e.agentSecretId } : {}),
    ...(e.overrides ? { overrides: [...e.overrides] } : {}),
  };
}

// ─── Audit ────────────────────────────────────────────────────────────────────

/** Ids and, when it was set, the delivery; files the event under the agent. */
function auditAttachment(
  c: Parameters<typeof stageConfigAudit>[0],
  attachment: AccountSecretAttachmentView,
  changed?: Pick<AccountSecretAttachmentView, "delivery">,
): void {
  const { id, agentId, templateId } = attachment;
  stageConfigAudit(
    c,
    {
      ids: [id, agentId ?? templateId ?? ""],
      ...(changed ? { changed: { ...changed } } : {}),
    },
    agentId ? { agentId } : undefined,
  );
}

// ─── App ──────────────────────────────────────────────────────────────────────

export function createSecretsApp(
  deps: SecretsApiDeps,
): OpenAPIHono<AdminAuthEnv> {
  const { secrets } = deps;

  const app = new OpenAPIHono<AdminAuthEnv>({
    // Issue paths and messages only: zod messages never carry the input.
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
    if (err instanceof ApiError) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 403 | 404 | 409 | 422 | 500 | 503,
      );
    }
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message }, err.status as 400 | 415);
    }
    // Error class only: never the error object, which could carry request data.
    console.error(
      "[secrets-api] unhandled error:",
      err instanceof Error ? err.name : "unknown",
    );
    return c.json({ error: "Internal server error" }, 500);
  });

  const common = {
    sessionSecret: deps.sessionSecret,
    agentTokenService: deps.agentTokenService,
    adminApiKeys: deps.adminApiKeys,
    isAdminSession: deps.isAdminSession,
  };
  const policy = {
    toolsTokenPolicy: deps.toolsTokenPolicy,
    runtimeTokenPolicy: deps.runtimeTokenPolicy,
  };
  const adminAuth = createAdminAuthFactory(common)(policy);
  const ownerAuth = deps.callerScopeResolver
    ? createOwnerAwareAuthFactory(common)({
        callerScopeResolver: deps.callerScopeResolver,
        ...policy,
      })
    : adminAuth;
  // Bearer keys and tokens keep the admin profile; browser sessions may be owners.
  const accountAuth: typeof adminAuth = (c, next) =>
    c.req.header("Authorization") !== undefined
      ? adminAuth(c, next)
      : ownerAuth(c, next);
  app.use("/accounts/:accountId/secrets", accountAuth);
  app.use("/accounts/:accountId/secrets/*", accountAuth);

  // Agent routes: the agent auth (members and owners through
  // scopeCanConfigureAgent for writes, tools/runtime token policies).
  const agentAuth = createAdminAuthFactory(common)({
    ...policy,
    ...(deps.callerScopeResolver
      ? { callerScopeResolver: deps.callerScopeResolver }
      : {}),
    ...(deps.getAgentAccountId
      ? { getAgentAccountId: deps.getAgentAccountId }
      : {}),
  });
  app.use("/agents/:id/secrets", agentAuth);
  app.use("/agents/:id/secrets/*", agentAuth);
  app.use("/agents/:id/model-sign-in", agentAuth);
  app.use("/agents/:id/secret-moves", agentAuth);

  type Reader = Parameters<typeof requireAccountConfigure>[0] &
    Parameters<typeof isPlatformCaller>[0];
  const requireRead = (c: Reader, accountId: string) => {
    if (isPlatformCaller(c)) return;
    requireAccountConfigure(c, accountId);
  };
  /** Account writes: admin or the owner of the path account; never a token. */
  const requireAccountWrite = (c: Reader, accountId: string) => {
    if ((c.get("scope") as AdminScope | undefined)?.kind === "agent") {
      throw new ForbiddenError("agent tokens cannot write or attach secrets");
    }
    requireAccountConfigure(c, accountId);
  };
  /**
   * Agent writes: the middleware admitted admins and the agent's owners and
   * members; this refuses every token and key that is not an admin.
   */
  const requireAgentWrite = (c: {
    get: (k: "scope" | "isAdmin") => unknown;
  }) => {
    if (c.get("isAdmin") === true) return;
    const kind = (c.get("scope") as AdminScope | undefined)?.kind;
    if (kind !== undefined) {
      throw new ForbiddenError(
        kind === "agent"
          ? "agent tokens cannot write secrets"
          : "this key cannot write secrets",
      );
    }
  };

  /** An admin, or the owner of the agent's account. */
  const mayUseAccountSecretsFor = async (
    c: unknown,
    agentId: string,
  ): Promise<boolean> => {
    // The auth middleware sets these; the app's env type does not name them.
    const get = (k: string) => (c as { get(k: string): unknown }).get(k);
    if (get("isAdmin") === true) return true;
    const email = get("callerEmail") as string | undefined;
    if (!email || !deps.callerScopeResolver) return false;
    return scopeCanAdministerAgent(
      await deps.callerScopeResolver(email, false),
      await deps.getAgentAccountId?.(agentId),
    );
  };

  // ── Account secrets ──

  app.openapi(listAccountSecretsRoute, async (c) => {
    const { accountId } = c.req.valid("param");
    requireRead(c, accountId);
    const list = await secrets.listAccountSecrets(accountId);
    return c.json({ secrets: list.map(serializeAccountSecret) }, 200);
  });

  app.openapi(createAccountSecretRoute, async (c) => {
    const { accountId } = c.req.valid("param");
    requireAccountWrite(c, accountId);
    const { name, value } = c.req.valid("json");
    const secret = await secrets.createAccountSecret(accountId, {
      name,
      value,
    });
    stageConfigAudit(c, { label: secret.name }, { targetId: secret.id });
    return c.json(serializeAccountSecret(secret), 201);
  });

  app.openapi(getAccountSecretRoute, async (c) => {
    const { accountId, secretId } = c.req.valid("param");
    requireRead(c, accountId);
    const secret = await secrets.getAccountSecret(accountId, secretId);
    return c.json(serializeAccountSecret(secret), 200);
  });

  app.openapi(replaceAccountSecretRoute, async (c) => {
    const { accountId, secretId } = c.req.valid("param");
    requireAccountWrite(c, accountId);
    const { value } = c.req.valid("json");
    const secret = await secrets.replaceAccountSecretValue(
      accountId,
      secretId,
      value,
    );
    stageConfigAudit(c, { label: secret.name, keys: ["value"] });
    return c.json(serializeAccountSecret(secret), 200);
  });

  app.openapi(deleteAccountSecretRoute, async (c) => {
    const { accountId, secretId } = c.req.valid("param");
    requireAccountWrite(c, accountId);
    const { confirm } = c.req.valid("query");
    const secret = await secrets.deleteAccountSecret(accountId, secretId, {
      confirm: confirm === "true",
    });
    stageConfigAudit(c, {
      label: secret.name,
      ids: [
        ...secret.usage.agents.map((a) => a.agentId),
        ...secret.usage.templates.map((t) => t.templateId),
      ],
    });
    return c.body(null, 204);
  });

  app.openapi(attachRoute, async (c) => {
    const { accountId, secretId } = c.req.valid("param");
    requireAccountWrite(c, accountId);
    const input = c.req.valid("json");
    const attachment = await secrets.attachAccountSecret(
      accountId,
      secretId,
      input,
    );
    auditAttachment(c, attachment, { delivery: attachment.delivery });
    return c.json(serializeAttachment(attachment), 201);
  });

  app.openapi(updateAttachmentRoute, async (c) => {
    const { accountId, secretId, attachmentId } = c.req.valid("param");
    requireAccountWrite(c, accountId);
    const { delivery } = c.req.valid("json");
    const attachment = await secrets.updateAttachmentDelivery(
      accountId,
      secretId,
      attachmentId,
      delivery,
    );
    auditAttachment(c, attachment, { delivery: attachment.delivery });
    return c.json(serializeAttachment(attachment), 200);
  });

  app.openapi(detachRoute, async (c) => {
    const { accountId, secretId, attachmentId } = c.req.valid("param");
    requireAccountWrite(c, accountId);
    const attachment = await secrets.detachAccountSecret(
      accountId,
      secretId,
      attachmentId,
    );
    auditAttachment(c, attachment);
    return c.body(null, 204);
  });

  // ── Agent secrets ──

  app.openapi(listAgentSecretsRoute, async (c) => {
    const { id } = c.req.valid("param");
    const [own, effective, template] = await Promise.all([
      secrets.listAgentSecrets(id),
      secrets.listEffectiveSecrets(id),
      deps.templateSecrets?.secretStatus(id),
    ]);
    return c.json(
      {
        secrets: own.map(serializeAgentSecret),
        effective: effective.map(serializeEffective),
        ...(template
          ? {
              templateSecrets: template.secrets,
              incomplete: template.incomplete,
            }
          : {}),
      },
      200,
    );
  });

  app.openapi(setAgentSecretRoute, async (c) => {
    const { id, name } = c.req.valid("param");
    requireAgentWrite(c);
    const input = c.req.valid("json");
    const secret = await secrets.setAgentSecret(id, name, input);
    stageConfigAudit(c, {
      label: secret.name,
      ...(input.value !== undefined ? { keys: ["value"] } : {}),
      ...(input.delivery !== undefined
        ? { changed: { delivery: secret.delivery } }
        : {}),
    });
    return c.json(serializeAgentSecret(secret), 200);
  });

  app.openapi(deleteAgentSecretRoute, async (c) => {
    const { id, name } = c.req.valid("param");
    requireAgentWrite(c);
    await secrets.deleteAgentSecret(id, name);
    stageConfigAudit(c, { label: name });
    return c.body(null, 204);
  });

  app.openapi(setModelSignInRoute, async (c) => {
    const { id } = c.req.valid("param");
    requireAgentWrite(c);
    const service = deps.modelSignIn;
    if (!service) throw new NotFoundError("model sign-in is not available");
    const mayUseAccountSecrets = await mayUseAccountSecretsFor(c, id);
    const choice = await service.save(id, c.req.valid("json"), {
      mayUseAccountSecrets,
    });
    stageConfigAudit(c, { label: "model sign-in", ids: [choice.method] });
    return c.json(choice, 200);
  });

  // ── Moving old copies ──

  const moveService = () => {
    if (!deps.secretMoves) {
      throw new NotFoundError("moving secrets is not available");
    }
    return deps.secretMoves;
  };

  app.openapi(listSecretMovesRoute, async (c) => {
    const { id } = c.req.valid("param");
    const items = await moveService().inventory(id);
    return c.json({ items }, 200);
  });

  app.openapi(applySecretMoveRoute, async (c) => {
    const { id } = c.req.valid("param");
    requireAgentWrite(c);
    const input = c.req.valid("json");
    const result = await moveService().apply(id, input, {
      mayUseAccountSecrets: await mayUseAccountSecretsFor(c, id),
    });
    stageConfigAudit(c, {
      label: result.key,
      ids: [result.kind, ...(result.header ? [result.header] : [])],
      changed: {
        action: result.action,
        ...(result.secretName ? { secretName: result.secretName } : {}),
        ...(result.scope ? { scope: result.scope } : {}),
      },
    });
    return c.json(result, 200);
  });

  return app;
}
