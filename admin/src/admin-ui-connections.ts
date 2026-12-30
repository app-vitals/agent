/**
 * admin/src/admin-ui-connections.ts
 * The secret writes behind the agent's Connections tab.
 *
 *   POST /admin/agents/:id/secrets                      add an own secret
 *   POST /admin/agents/:id/secrets/:name/replace        new value
 *   POST /admin/agents/:id/secrets/:name/delivery       broker or exposed
 *   POST /admin/agents/:id/secrets/:name/delete
 *   POST /admin/agents/:id/secret-attachments           attach a shared secret
 *   POST /admin/agents/:id/secret-attachments/:attachmentId/delivery
 *   POST /admin/agents/:id/secret-attachments/:attachmentId/delete
 *   POST /admin/agents/:id/connection-tokens/:name          set or replace
 *   POST /admin/agents/:id/connection-tokens/:name/delete
 *
 * Stored chat, source-control and voice tokens: whoever may configure the
 * agent. They are written to the runtime credential record.
 * Own secrets: whoever may configure the agent. Attachments: a platform admin
 * or the owner of the agent's account. The rules themselves are SecretStore's;
 * a value is read from the form, passed to it and dropped: it is never
 * rendered, logged, redirected or audited.
 */

import type { Context, Hono, MiddlewareHandler } from "hono";
import type { AdminUIEnv } from "./admin-ui.ts";
import {
  CONNECTION_TOKEN_NAMES,
  SOURCE_CONTROL_CONNECTION_TOKEN,
} from "./admin-ui-connections-pages.ts";
import { agentSectionPath } from "./admin-ui-pages.ts";
import type { AgentEnvService } from "./agent-envs.ts";
import type { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { stageConfigAudit } from "./audit-config-detail.ts";
import { auditTarget } from "./audit-middleware.ts";
import {
  ApiError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import type { GithubProvisioningService } from "./github-provisioning-service.ts";
import {
  type SecretStoreService,
  validateSecretDelivery,
  validateSecretName,
  validateSecretValue,
} from "./secret-store.ts";
import type { SlackProvisioningService } from "./slack-provisioning-service.ts";

/** The slice of SecretStoreService the agent page uses. */
export interface AgentSecretsUiStore {
  listEffectiveSecrets: SecretStoreService["listEffectiveSecrets"];
  listAccountSecrets: SecretStoreService["listAccountSecrets"];
  setAgentSecret: SecretStoreService["setAgentSecret"];
  deleteAgentSecret: SecretStoreService["deleteAgentSecret"];
  attachAccountSecret: SecretStoreService["attachAccountSecret"];
  updateAttachmentDelivery: SecretStoreService["updateAttachmentDelivery"];
  detachAccountSecret: SecretStoreService["detachAccountSecret"];
}

/** The secret a generic form gives a connection. */
export interface SecretChoice {
  /** A new own secret, or one the agent already receives. */
  mode: "new" | "existing";
  name: string;
  /** New secrets only. */
  value: string;
}

export interface WithSecretOptions<T> {
  store: AgentSecretsUiStore;
  agentId: string;
  choice: SecretChoice;
  mayUseAccountSecrets: boolean;
  /** Saves whatever references the secret. */
  run: () => Promise<T>;
}

/**
 * One submit for a secret and what references it. A new secret never takes a
 * name the agent already receives, and is removed again when `run` fails.
 */
export async function withSecret<T>(opts: WithSecretOptions<T>): Promise<T> {
  const { store, agentId, choice, run } = opts;
  const name = validateSecretName(choice.name);
  const existing = (await store.listEffectiveSecrets(agentId)).find(
    (s) => s.name === name,
  );
  if (choice.mode === "existing") {
    if (!existing) {
      throw new UnprocessableEntityError(`the agent has no secret ${name}`);
    }
    if (existing.source === "account" && !opts.mayUseAccountSecrets) {
      throw new ForbiddenError(
        `${name} is a shared account secret: only the account owner or an admin can choose where it is sent`,
      );
    }
    return run();
  }
  const value = validateSecretValue(choice.value);
  if (existing) {
    throw new ConflictError(
      `the agent already has a secret ${name}: choose it as an existing secret or use another name`,
    );
  }
  await store.setAgentSecret(agentId, name, { value, delivery: "broker" });
  try {
    return await run();
  } catch (err) {
    await store.deleteAgentSecret(agentId, name);
    throw err;
  }
}

/** Who owns the agent's account secrets, and whether the caller may. */
export interface AccountSecretAccess {
  accountId: string | null;
  allowed: boolean;
}

export interface AgentSecretRouteDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  /** Absent: the routes answer 404. */
  store: AgentSecretsUiStore | undefined;
  /** The caller may configure the agent. */
  canManageAgent: (c: Context<AdminUIEnv>, agentId: string) => Promise<boolean>;
  accountSecretAccess: (
    c: Context<AdminUIEnv>,
    agentId: string,
  ) => Promise<AccountSecretAccess>;
}

interface SecretRequest {
  store: AgentSecretsUiStore;
  agentId: string;
  form: FormData;
}

const field = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
};

export function registerAgentSecretRoutes(
  app: Hono<AdminUIEnv>,
  deps: AgentSecretRouteDeps,
): void {
  const base = "/admin/agents/:id";

  /** Access check, form read and error display around one write. */
  async function write(
    c: Context<AdminUIEnv>,
    run: (req: SecretRequest) => Promise<void>,
  ): Promise<Response> {
    const agentId = c.req.param("id") ?? "";
    if (!(await deps.canManageAgent(c, agentId))) {
      return new Response("Forbidden", { status: 403 });
    }
    const store = deps.store;
    if (!store) return new Response("Not found", { status: 404 });
    const form = await c.req.formData().catch(() => new FormData());
    try {
      await run({ store, agentId, form });
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return new Response(err.message, { status: 403 });
      }
      // 503: no encryption key, so a secret cannot be saved.
      if (!(err instanceof ApiError) || err.statusCode === 500) throw err;
      return c.redirect(
        agentSectionPath(agentId, "connections", { error: err.message }),
        302,
      );
    }
    return c.redirect(agentSectionPath(agentId, "connections"), 302);
  }

  /** The agent's own secret of this name; a shared one is refused. */
  async function requireOwn(req: SecretRequest, name: string): Promise<void> {
    const secret = (await req.store.listEffectiveSecrets(req.agentId)).find(
      (s) => s.name === name,
    );
    if (!secret) throw new NotFoundError("secret not found");
    if (secret.source !== "agent") {
      throw new ForbiddenError(
        `${name} is a shared account secret: it is managed in the account's secrets`,
      );
    }
  }

  app.post(`${base}/secrets`, deps.requireAuth, (c) =>
    write(c, async (req) => {
      const name = validateSecretName(field(req.form, "name").trim());
      // Not trimmed: a value's whitespace is the user's business.
      const value = validateSecretValue(field(req.form, "value"));
      const delivery = validateSecretDelivery(
        field(req.form, "delivery") || "broker",
      );
      const effective = await req.store.listEffectiveSecrets(req.agentId);
      if (effective.some((s) => s.name === name && s.source === "agent")) {
        throw new ConflictError(
          `the agent already has a secret ${name}: replace its value instead`,
        );
      }
      await req.store.setAgentSecret(req.agentId, name, { value, delivery });
      stageConfigAudit(c, { label: name, ids: [delivery] });
    }),
  );

  app.post(`${base}/secrets/:name/replace`, deps.requireAuth, (c) =>
    write(c, async (req) => {
      const name = c.req.param("name") ?? "";
      await requireOwn(req, name);
      await req.store.setAgentSecret(req.agentId, name, {
        value: validateSecretValue(field(req.form, "value")),
      });
      stageConfigAudit(c, { label: name, keys: ["value"] });
    }),
  );

  app.post(`${base}/secrets/:name/delivery`, deps.requireAuth, (c) =>
    write(c, async (req) => {
      const name = c.req.param("name") ?? "";
      await requireOwn(req, name);
      const delivery = validateSecretDelivery(field(req.form, "delivery"));
      await req.store.setAgentSecret(req.agentId, name, { delivery });
      stageConfigAudit(c, { label: name, ids: [delivery] });
    }),
  );

  app.post(`${base}/secrets/:name/delete`, deps.requireAuth, (c) =>
    write(c, async (req) => {
      const name = c.req.param("name") ?? "";
      await requireOwn(req, name);
      await req.store.deleteAgentSecret(req.agentId, name);
      stageConfigAudit(c, { label: name });
    }),
  );

  /** The account to attach in; only its owner and admins get past. */
  async function ownerAccount(
    c: Context<AdminUIEnv>,
    agentId: string,
  ): Promise<string> {
    const access = await deps.accountSecretAccess(c, agentId);
    if (!access.allowed || !access.accountId) {
      throw new ForbiddenError(
        "only the account owner or an admin can manage shared secrets",
      );
    }
    auditTarget(c, { accountId: access.accountId });
    return access.accountId;
  }

  /** An attachment of this agent's own, not another agent's or a template's. */
  async function requireAttachment(
    req: SecretRequest,
    attachmentId: string,
  ): Promise<{ secretId: string; name: string }> {
    const hit = (await req.store.listEffectiveSecrets(req.agentId)).find(
      (s) => s.attachmentId === attachmentId && s.via === "agent",
    );
    if (!hit?.secretId) throw new NotFoundError("attachment not found");
    return { secretId: hit.secretId, name: hit.name };
  }

  app.post(`${base}/secret-attachments`, deps.requireAuth, (c) =>
    write(c, async (req) => {
      const accountId = await ownerAccount(c, req.agentId);
      const secretId = field(req.form, "secretId");
      const delivery = validateSecretDelivery(
        field(req.form, "delivery") || "broker",
      );
      const created = await req.store.attachAccountSecret(accountId, secretId, {
        agentId: req.agentId,
        delivery,
      });
      stageConfigAudit(
        c,
        { ids: [req.agentId, delivery] },
        { targetId: created.secretId },
      );
    }),
  );

  app.post(
    `${base}/secret-attachments/:attachmentId/delivery`,
    deps.requireAuth,
    (c) =>
      write(c, async (req) => {
        const accountId = await ownerAccount(c, req.agentId);
        const attachmentId = c.req.param("attachmentId") ?? "";
        const hit = await requireAttachment(req, attachmentId);
        const delivery = validateSecretDelivery(field(req.form, "delivery"));
        await req.store.updateAttachmentDelivery(
          accountId,
          hit.secretId,
          attachmentId,
          delivery,
        );
        stageConfigAudit(
          c,
          { label: hit.name, ids: [req.agentId, delivery] },
          { targetId: hit.secretId },
        );
      }),
  );

  app.post(
    `${base}/secret-attachments/:attachmentId/delete`,
    deps.requireAuth,
    (c) =>
      write(c, async (req) => {
        const accountId = await ownerAccount(c, req.agentId);
        const attachmentId = c.req.param("attachmentId") ?? "";
        const hit = await requireAttachment(req, attachmentId);
        await req.store.detachAccountSecret(
          accountId,
          hit.secretId,
          attachmentId,
        );
        stageConfigAudit(
          c,
          { label: hit.name, ids: [req.agentId] },
          { targetId: hit.secretId },
        );
      }),
  );
}

export interface ConnectionTokenRouteDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  /** Absent: the routes answer 404. */
  record: Pick<AgentRuntimeCredentialService, "set" | "delete"> | undefined;
  env: Pick<AgentEnvService, "deleteKey">;
  /** Saves the Slack app token, as the connect flow does. */
  slack: Pick<SlackProvisioningService, "saveAppToken">;
  /** Saves the source-control token, with the variable copy it may need. */
  github: Pick<GithubProvisioningService, "startPatConnect">;
  /** The caller may configure the agent. */
  canManageAgent: (c: Context<AdminUIEnv>, agentId: string) => Promise<boolean>;
}

/** What a token of this name must start with. */
const TOKEN_PREFIXES: Readonly<Record<string, string>> = {
  SLACK_BOT_TOKEN: "xoxb-",
};

export function registerConnectionTokenRoutes(
  app: Hono<AdminUIEnv>,
  deps: ConnectionTokenRouteDeps,
): void {
  const base = "/admin/agents/:id/connection-tokens/:name";

  /** Access and name checks and error display around one write. */
  async function write(
    c: Context<AdminUIEnv>,
    run: (
      record: NonNullable<ConnectionTokenRouteDeps["record"]>,
      agentId: string,
      name: string,
    ) => Promise<void>,
  ): Promise<Response> {
    const agentId = c.req.param("id") ?? "";
    if (!(await deps.canManageAgent(c, agentId))) {
      return new Response("Forbidden", { status: 403 });
    }
    const name = c.req.param("name") ?? "";
    if (!deps.record || !CONNECTION_TOKEN_NAMES.includes(name)) {
      return new Response("Not found", { status: 404 });
    }
    try {
      await run(deps.record, agentId, name);
    } catch (err) {
      if (!(err instanceof ApiError) || err.statusCode === 500) throw err;
      return c.redirect(
        agentSectionPath(agentId, "connections", { error: err.message }),
        302,
      );
    }
    stageConfigAudit(c, { label: name });
    return c.redirect(agentSectionPath(agentId, "connections"), 302);
  }

  app.post(base, deps.requireAuth, (c) =>
    write(c, async (record, agentId, name) => {
      const form = await c.req.formData().catch(() => new FormData());
      // A pasted token never carries meaningful surrounding whitespace.
      const value = field(form, "value").trim();
      if (!value) throw new UnprocessableEntityError(`${name} is required`);
      const prefix = TOKEN_PREFIXES[name];
      if (prefix && !value.startsWith(prefix)) {
        throw new UnprocessableEntityError(`${name} must start with ${prefix}`);
      }
      let result: { ok: true } | { ok: false; error: string };
      if (name === SOURCE_CONTROL_CONNECTION_TOKEN.name) {
        result = await deps.github.startPatConnect(agentId, value);
      } else if (name === "SLACK_APP_TOKEN") {
        result = await deps.slack.saveAppToken(agentId, value);
      } else {
        await record.set(agentId, { [name]: value });
        return;
      }
      if (!result.ok) throw new UnprocessableEntityError(result.error);
    }),
  );

  app.post(`${base}/delete`, deps.requireAuth, (c) =>
    write(c, async (record, agentId, name) => {
      // The variable copy first: a failure leaves the token stored, so the
      // row still offers Remove.
      await deps.env.deleteKey(agentId, name);
      await record.delete(agentId, [name]);
    }),
  );
}
