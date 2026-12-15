/**
 * admin/src/admin-ui-github-enterprise.ts
 * GET/POST /admin/settings/github-enterprise — admin-only settings page for
 * the optional enterprise GitHub Apps (GHE-1.4). A thin UI over the GHE-1.3
 * /github-enterprise API: every action calls that API (with the caller's
 * session cookie, so its own admin check applies) and surfaces its typed
 * `{ error }` bodies as readable messages. No key is ever read back.
 */

import type { Context, Hono, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { AdminUIEnv } from "./admin-ui.ts";
import {
  isUnknownAccountId,
  selectedSingleAdminAccountId,
} from "./admin-ui-account-selection.ts";
import {
  ADMIN_GITHUB_ENTERPRISE_PATH as BASE,
  type GheOrgs,
  type GheStatus,
  renderGithubEnterpriseSettingsPage,
} from "./admin-ui-github-enterprise-pages.ts";
import type { SettingsNav } from "./admin-ui-settings-layout.ts";
import {
  type AccountActor,
  type CallerScopeResolver,
  resolveAccountActor,
} from "./caller-scope.ts";
import { readPrivateKeyField } from "./github-enterprise-pem-upload.ts";
import { warningCodeFor } from "./github-enterprise-warnings.ts";

export interface AdminGithubEnterpriseRouteDepsAccounts {
  listWithCounts: () => Promise<{ id: string; name: string }[]>;
}

export interface AdminGithubEnterpriseRouteDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  /** Calls the GHE-1.3 API app (its `.request`), e.g. `/github-enterprise/apps`. */
  api: (path: string, init?: RequestInit) => Response | Promise<Response>;
  /** Accounts the navbar selection resolves against; omitted = no account scope. */
  accounts?: AdminGithubEnterpriseRouteDepsAccounts;
  /** Navbar account cookie name; the page follows that selection. */
  accountCookieName?: string;
  /**
   * Resolves the caller's account and role so an account owner can use the
   * page for their own account. Absent = admins only.
   */
  callerScopeResolver?: CallerScopeResolver;
  /** Settings sidebar nav (SGL-2.2). */
  settingsNav?: SettingsNav;
  html: (content: string, opts?: { status?: number }) => Response;
}

const NOTICES: Record<string, string> = {
  saved: "Credentials saved. Validate the app to check its permissions.",
  deleted: "App removed.",
  validated: "Validation finished; see the status below.",
};

// Deliberately not imported from the enterprise credential service: that
// key-bearing module stays out of the UI layer (see the isolation test).
const ROLES = ["installer", "lookup"] as const;
const isRole = (v: string): v is (typeof ROLES)[number] =>
  (ROLES as readonly string[]).includes(v);

interface ApiResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

export function registerAdminGithubEnterpriseRoutes(
  app: Hono<AdminUIEnv>,
  deps: AdminGithubEnterpriseRouteDeps,
): void {
  /**
   * Who is acting. Admins keep the navbar account selection (`admin`); an
   * owner is confined to their own account and any selector (query, form
   * field or navbar cookie) naming another is `denied`, like members and
   * callers without an account.
   */
  const actorOf = async (
    c: Context<AdminUIEnv>,
    explicit?: string,
  ): Promise<AccountActor> => {
    if (c.var.isAdmin === true) return { kind: "admin", accountId: undefined };
    if (!deps.callerScopeResolver) return { kind: "denied" };
    const scope = await deps.callerScopeResolver(c.var.userEmail, false);
    return resolveAccountActor(scope, {
      accountId: explicit,
      account: c.req.query("account"),
      accountIdQuery: c.req.query("accountId"),
      cookie: deps.accountCookieName
        ? getCookie(c, deps.accountCookieName)
        : undefined,
    });
  };

  const forbidden = () => new Response("Forbidden", { status: 403 });

  const requireAdmin: MiddlewareHandler<AdminUIEnv> = async (c, next) =>
    (await actorOf(c)).kind === "denied" ? forbidden() : next();

  async function call<T>(
    c: Context<AdminUIEnv>,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<ApiResult<T>> {
    const headers: Record<string, string> = {};
    const cookie = c.req.header("cookie");
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await deps.api(path, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      return { ok: false, status: 500, error: "The request failed." };
    }
    if (res.ok) {
      const data = res.status === 204 ? undefined : ((await res.json()) as T);
      return { ok: true, status: res.status, data };
    }
    let error = `The request failed (HTTP ${res.status}).`;
    try {
      const j = (await res.json()) as { error?: unknown };
      if (typeof j.error === "string" && j.error) error = j.error;
    } catch {
      // keep the generic message
    }
    return { ok: false, status: res.status, error };
  }

  const field = (form: FormData, name: string) =>
    (form.get(name)?.toString() ?? "").trim();

  /**
   * The single account this page edits: explicit param / the form's hidden
   * field, else the navbar cookie, else the first account by name.
   */
  const scopeOf = async (c: Context<AdminUIEnv>, form?: FormData) => {
    let accountId: string | undefined;
    let unknown = false;
    const actor = await actorOf(
      c,
      (form ? field(form, "accountId") : "") || undefined,
    );
    if (actor.kind === "denied") {
      return { accountId, q: "", unknown, denied: true, actor };
    }
    if (actor.kind === "owner") {
      return {
        accountId: actor.accountId,
        q: `accountId=${encodeURIComponent(actor.accountId)}`,
        unknown,
        denied: false,
        actor,
      };
    }
    if (deps.accounts) {
      const accounts = await deps.accounts.listWithCounts().catch(() => []);
      const explicit = (form ? field(form, "accountId") : "") || undefined;
      // A form naming a vanished account (stale tab) must not write to
      // another one; POST routes turn this into a 404.
      unknown = isUnknownAccountId(accounts, explicit);
      accountId = selectedSingleAdminAccountId(
        c,
        accounts,
        deps.accountCookieName,
        explicit,
      );
    }
    const q = accountId ? `accountId=${encodeURIComponent(accountId)}` : "";
    return { accountId, q, unknown, denied: false, actor };
  };
  const accountNotFound = () =>
    new Response("Account not found", { status: 404 });
  const withQuery = (path: string, q: string) =>
    q ? `${path}${path.includes("?") ? "&" : "?"}${q}` : path;

  async function renderPage(
    c: Context<AdminUIEnv>,
    flash: { error?: string; notice?: string; status?: number } = {},
    form?: FormData,
  ): Promise<Response> {
    const { accountId, q, denied, actor } = await scopeOf(c, form);
    if (denied) return forbidden();
    const statusRes = await call<GheStatus>(
      c,
      "GET",
      withQuery("/github-enterprise/apps", q),
    );
    if (!statusRes.ok || !statusRes.data) {
      return deps.html(
        renderGithubEnterpriseSettingsPage({
          userEmail: c.var.userEmail,
          isAdmin: c.var.isAdmin === true,
          isOwner: actor.kind === "owner",
          ...(deps.settingsNav ? { nav: deps.settingsNav } : {}),
          status: { configured: false, installer: null, lookup: null },
          error: flash.error ?? statusRes.error,
        }),
        { status: statusRes.status >= 400 ? statusRes.status : 500 },
      );
    }
    const status = statusRes.data;
    let orgs: GheOrgs | undefined;
    let orgsError: string | undefined;
    if (status.installer) {
      const r = await call<GheOrgs>(
        c,
        "GET",
        withQuery("/github-enterprise/orgs", q),
      );
      if (r.ok) orgs = r.data;
      else orgsError = r.error;
    }
    const noticeKey = c.req.query("notice");
    const notice = flash.notice ?? (noticeKey ? NOTICES[noticeKey] : undefined);
    return deps.html(
      renderGithubEnterpriseSettingsPage({
        userEmail: c.var.userEmail,
        isAdmin: c.var.isAdmin === true,
        isOwner: actor.kind === "owner",
        ...(deps.settingsNav ? { nav: deps.settingsNav } : {}),
        status,
        accountId,
        orgs,
        orgsError,
        error: flash.error,
        notice,
        warnings: c.req.query("warn")?.split(",").filter(Boolean),
      }),
      { status: flash.status ?? 200 },
    );
  }

  async function readForm(c: Context<AdminUIEnv>): Promise<FormData> {
    try {
      return await c.req.formData();
    } catch {
      return new FormData();
    }
  }
  const back = (q: string, notice: string, c: Context<AdminUIEnv>) =>
    c.redirect(`${BASE}?notice=${notice}${q ? `&${q}` : ""}`, 302);
  const fail = (
    c: Context<AdminUIEnv>,
    r: ApiResult<unknown>,
    form?: FormData,
  ) =>
    renderPage(
      c,
      { error: r.error, status: r.status >= 400 ? r.status : 400 },
      form,
    );

  // Each page edits one account, following the navbar selection.
  app.get(BASE, deps.requireAuth, requireAdmin, (c) => renderPage(c));

  app.post(`${BASE}/apps/:role`, deps.requireAuth, requireAdmin, async (c) => {
    const role = c.req.param("role");
    if (!isRole(role)) return new Response("Not Found", { status: 404 });
    const form = await readForm(c);
    const { q, unknown, denied } = await scopeOf(c, form);
    if (denied) return forbidden();
    if (unknown) return accountNotFound();
    const enterpriseSlug = field(form, "enterpriseSlug");
    const key = await readPrivateKeyField(form);
    if (!key.ok) {
      return renderPage(c, { error: key.error, status: 400 }, form);
    }
    const r = await call(
      c,
      "PUT",
      withQuery(`/github-enterprise/apps/${role}`, q),
      {
        appId: field(form, "appId"),
        slug: field(form, "slug"),
        ...(enterpriseSlug ? { enterpriseSlug } : {}),
        // Pasted or uploaded; never echoed back to the page.
        privateKey: key.pem,
      },
    );
    return r.ok ? back(q, "saved", c) : fail(c, r, form);
  });

  app.post(
    `${BASE}/apps/:role/validate`,
    deps.requireAuth,
    requireAdmin,
    async (c) => {
      const role = c.req.param("role");
      if (!isRole(role)) return new Response("Not Found", { status: 404 });
      const form = await readForm(c);
      const { q, unknown, denied } = await scopeOf(c, form);
      if (denied) return forbidden();
      if (unknown) return accountNotFound();
      const r = await call<{ warnings?: string[] }>(
        c,
        "POST",
        withQuery(`/github-enterprise/apps/${role}/validate`, q),
      );
      if (!r.ok) return fail(c, r, form);
      // Warnings ride the redirect as stable codes, never free text.
      const codes = (r.data?.warnings ?? [])
        .map(warningCodeFor)
        .filter((x): x is NonNullable<typeof x> => x !== undefined);
      return c.redirect(
        `${BASE}?notice=validated${codes.length ? `&warn=${codes.join(",")}` : ""}${q ? `&${q}` : ""}`,
        302,
      );
    },
  );

  app.post(
    `${BASE}/apps/:role/delete`,
    deps.requireAuth,
    requireAdmin,
    async (c) => {
      const role = c.req.param("role");
      if (!isRole(role)) return new Response("Not Found", { status: 404 });
      const form = await readForm(c);
      const { q, unknown, denied } = await scopeOf(c, form);
      if (denied) return forbidden();
      if (unknown) return accountNotFound();
      const r = await call(
        c,
        "DELETE",
        withQuery(`/github-enterprise/apps/${role}`, q),
      );
      return r.ok ? back(q, "deleted", c) : fail(c, r, form);
    },
  );
}
