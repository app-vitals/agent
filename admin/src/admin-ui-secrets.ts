/**
 * admin/src/admin-ui-secrets.ts
 * GET/POST /admin/settings/secrets: Settings > Secrets, a thin UI over the
 * account side of SecretStoreService. Platform admins manage any account's
 * secrets (the navbar selection); account owners only their own; members,
 * ownerless callers and other accounts get 403. Cross-origin posts are
 * refused by the console origin check on /admin/*.
 *
 * A value is read from the form, passed to the store and dropped: it is never
 * rendered, logged, redirected or audited.
 */

import type { Context, Hono, MiddlewareHandler } from "hono";
import type { AccountService } from "./accounts.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import {
  isUnknownAccountId,
  selectedSingleAdminAccountId,
} from "./admin-ui-account-selection.ts";
import {
  renderSecretDeletePage,
  renderSecretsPage,
  type SecretsPageBaseOptions,
  secretUsageStamp,
} from "./admin-ui-secrets-pages.ts";
import {
  SETTINGS_SECRETS_PATH as BASE,
  type SettingsNav,
} from "./admin-ui-settings-layout.ts";
import { stageConfigAudit } from "./audit-config-detail.ts";
import { auditTarget } from "./audit-middleware.ts";
import {
  type CallerScopeResolver,
  resolveAccountActor,
} from "./caller-scope.ts";
import { ApiError, ConflictError } from "./errors.ts";
import type { SecretStoreService } from "./secret-store.ts";
import type { SpecialtyTypeResolver } from "./specialty-types.ts";

export interface AdminSecretsRouteDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  secretStore: Pick<
    SecretStoreService,
    | "listAccountSecrets"
    | "getAccountSecret"
    | "createAccountSecret"
    | "replaceAccountSecretValue"
    | "deleteAccountSecret"
  >;
  callerScopeResolver: CallerScopeResolver;
  accounts: Pick<AccountService, "listWithCounts">;
  /** Navbar account cookie name; an admin's page follows that selection. */
  accountCookieName?: string;
  specialtyRegistry: Pick<SpecialtyTypeResolver, "tryGetType">;
  settingsNav?: SettingsNav;
  /** Zone for change dates when the request carries no resolved one. */
  timezone: string;
  html: (content: string, opts?: { status?: number }) => Response;
}

// A Map, so a query value such as "constructor" finds nothing.
const NOTICES: ReadonlyMap<string, string> = new Map([
  ["added", "Secret added."],
  ["replaced", "Secret value replaced."],
  ["deleted", "Secret deleted."],
]);

/** The account a request acts on. */
interface Scope {
  accountId: string;
  accountName?: string;
}

interface Flash {
  error?: string;
  notice?: string;
  status?: number;
}

const field = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
};

export function registerAdminSecretsRoutes(
  app: Hono<AdminUIEnv>,
  deps: AdminSecretsRouteDeps,
): void {
  const { secretStore } = deps;

  /**
   * The account to act on, or the refusal to answer with. An owner is pinned
   * to their own account; `strict` (writes) makes an admin naming an unknown
   * account a 404 instead of falling back to another one.
   */
  async function resolveScope(
    c: Context<AdminUIEnv>,
    requested: string,
    strict: boolean,
  ): Promise<Scope | Response> {
    let owned: string | undefined;
    if (c.var.isAdmin !== true) {
      const actor = resolveAccountActor(
        await deps.callerScopeResolver(c.var.userEmail, false),
        {
          accountId: requested,
          account: c.req.query("account"),
          accountIdQuery: c.req.query("accountId"),
        },
      );
      if (actor.kind !== "owner") {
        return new Response("Forbidden", { status: 403 });
      }
      owned = actor.accountId;
    }
    const accounts = await deps.accounts.listWithCounts();
    if (!owned && strict && isUnknownAccountId(accounts, requested)) {
      return new Response("Account not found", { status: 404 });
    }
    const accountId =
      owned ??
      selectedSingleAdminAccountId(
        c,
        accounts,
        deps.accountCookieName,
        requested || undefined,
      );
    if (!accountId) {
      return new Response("No account selected", { status: 404 });
    }
    const accountName = accounts.find((a) => a.id === accountId)?.name;
    return { accountId, ...(accountName ? { accountName } : {}) };
  }

  function pageOptions(
    c: Context<AdminUIEnv>,
    scope: Scope,
    flash: Flash,
  ): SecretsPageBaseOptions {
    return {
      userEmail: c.var.userEmail,
      isAdmin: c.var.isAdmin === true,
      ...(deps.settingsNav ? { nav: deps.settingsNav } : {}),
      ...scope,
      timezone: c.var.timezone ?? deps.timezone,
      specialtyLabel: (s) =>
        deps.specialtyRegistry.tryGetType(s)?.displayName ?? s,
      ...(flash.error ? { error: flash.error } : {}),
      ...(flash.notice ? { notice: flash.notice } : {}),
    };
  }

  async function renderList(
    c: Context<AdminUIEnv>,
    scope: Scope,
    flash: Flash = {},
  ): Promise<Response> {
    const secrets = await secretStore.listAccountSecrets(scope.accountId);
    return deps.html(
      renderSecretsPage({ ...pageOptions(c, scope, flash), secrets }),
      { status: flash.status ?? 200 },
    );
  }

  async function renderConfirm(
    c: Context<AdminUIEnv>,
    scope: Scope,
    secretId: string,
    flash: Flash = {},
  ): Promise<Response> {
    const secret = await secretStore.getAccountSecret(
      scope.accountId,
      secretId,
    );
    return deps.html(
      renderSecretDeletePage({ ...pageOptions(c, scope, flash), secret }),
      { status: flash.status ?? 200 },
    );
  }

  /** Store errors (unknown secret, bad name, no key) render on the list. */
  async function inline(
    c: Context<AdminUIEnv>,
    scope: Scope,
    run: () => Promise<Response>,
  ): Promise<Response> {
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      return renderList(c, scope, {
        error: err.message,
        status: err.statusCode,
      });
    }
  }

  /** Reads the form, resolves its account, runs one write. */
  async function mutate(
    c: Context<AdminUIEnv>,
    run: (scope: Scope, form: FormData) => Promise<Response>,
  ): Promise<Response> {
    const form = await c.req.formData().catch(() => new FormData());
    const scope = await resolveScope(c, field(form, "accountId").trim(), true);
    if (scope instanceof Response) return scope;
    // The route path carries no account, so stage it for the audit event.
    auditTarget(c, { accountId: scope.accountId });
    return inline(c, scope, () => run(scope, form));
  }

  const done = (c: Context<AdminUIEnv>, scope: Scope, notice: string) =>
    c.redirect(
      `${BASE}?${new URLSearchParams({ accountId: scope.accountId, notice })}`,
      302,
    );

  app.get(BASE, deps.requireAuth, async (c) => {
    const scope = await resolveScope(c, "", false);
    if (scope instanceof Response) return scope;
    const notice = NOTICES.get(c.req.query("notice") ?? "");
    return renderList(c, scope, notice ? { notice } : {});
  });

  app.post(BASE, deps.requireAuth, (c) =>
    mutate(c, async (scope, form) => {
      const secret = await secretStore.createAccountSecret(scope.accountId, {
        name: field(form, "name").trim(),
        // Not trimmed: a value's whitespace is the user's business.
        value: field(form, "value"),
      });
      stageConfigAudit(c, { label: secret.name }, { targetId: secret.id });
      return done(c, scope, "added");
    }),
  );

  app.post(`${BASE}/:secretId/replace`, deps.requireAuth, (c) =>
    mutate(c, async (scope, form) => {
      const secret = await secretStore.replaceAccountSecretValue(
        scope.accountId,
        c.req.param("secretId") ?? "",
        field(form, "value"),
      );
      stageConfigAudit(c, { label: secret.name, keys: ["value"] });
      return done(c, scope, "replaced");
    }),
  );

  app.get(`${BASE}/:secretId/delete`, deps.requireAuth, async (c) => {
    const scope = await resolveScope(c, "", false);
    if (scope instanceof Response) return scope;
    return inline(c, scope, () =>
      renderConfirm(c, scope, c.req.param("secretId") ?? ""),
    );
  });

  app.post(`${BASE}/:secretId/delete`, deps.requireAuth, (c) =>
    mutate(c, async (scope, form) => {
      const secretId = c.req.param("secretId") ?? "";
      const current = await secretStore.getAccountSecret(
        scope.accountId,
        secretId,
      );
      const stamp = secretUsageStamp(current.usage);
      try {
        // Confirmed only for the usage that was listed; otherwise the store
        // refuses a secret anything uses.
        const secret = await secretStore.deleteAccountSecret(
          scope.accountId,
          secretId,
          { confirm: stamp !== "" && field(form, "confirm") === stamp },
        );
        stageConfigAudit(c, {
          label: secret.name,
          ids: [
            ...secret.usage.agents.map((a) => a.agentId),
            ...secret.usage.templates.map((t) => t.templateId),
          ],
        });
      } catch (err) {
        if (!(err instanceof ConflictError)) throw err;
        // A 4xx, so no delete is audited.
        return renderConfirm(c, scope, secretId, {
          error: "Not deleted. Check what uses this secret, then confirm.",
          status: 409,
        });
      }
      return done(c, scope, "deleted");
    }),
  );
}
