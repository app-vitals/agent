/**
 * admin/src/admin-ui-images.ts
 * GET/POST /admin/settings/registries and /admin/settings/images (AENV-1.5):
 * admin-only pages over the account registries and images API (AENV-1.3).
 * Every action calls that API with the caller's session cookie, so its own
 * admin check applies, and surfaces its `{ error }` bodies inline. Each page
 * manages one account (the navbar selection); an id from another account is
 * a 404 from the API. A registry credential is forwarded once and never
 * rendered, logged or redirected.
 */

import type { Context, Hono, MiddlewareHandler } from "hono";
import type { AccountService } from "./accounts.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import {
  isUnknownAccountId,
  selectedSingleAdminAccountId,
} from "./admin-ui-account-selection.ts";
import {
  ADMIN_IMAGES_PATH,
  ADMIN_REGISTRIES_PATH,
  type ImageRow,
  type RegistryRow,
  renderImagesPage,
  renderRegistriesPage,
} from "./admin-ui-images-pages.ts";
import type { SettingsNav } from "./admin-ui-settings-layout.ts";
import {
  type CallerScopeResolver,
  resolveAccountActor,
} from "./caller-scope.ts";

export type AccountImagesApi = (
  path: string,
  init?: RequestInit,
) => Response | Promise<Response>;

export interface AdminImagesRouteDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  /** Calls the account images API app (its `.request`). */
  api: AccountImagesApi;
  accounts: Pick<AccountService, "listWithCounts">;
  /**
   * Resolves a session's account and role so an account owner may use the
   * pages. Absent, the pages are admin-only.
   */
  callerScopeResolver?: CallerScopeResolver;
  accountCookieName?: string;
  settingsNav?: SettingsNav;
  /** Latest platform release version; absent disables the drift flag. */
  latestVersion?: string;
  html: (content: string, opts?: { status?: number }) => Response;
}

interface ApiResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

/** Calls the API with the caller's cookie; errors become readable messages. */
export async function callImagesApi<T>(
  api: AccountImagesApi,
  cookie: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await api(path, {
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

const NOTICES: Record<string, string> = {
  "registry-added": "Registry added.",
  "registry-deleted": "Registry deleted.",
  "registry-credential-updated": "Registry credential updated.",
  "registry-credential-cleared": "Registry credential cleared.",
  "image-added": "Image added.",
  "image-deleted": "Image deleted.",
  "image-resolved": "Image re-resolved.",
};

const field = (form: FormData, name: string) =>
  (form.get(name)?.toString() ?? "").trim();

export function registerAdminImagesRoutes(
  app: Hono<AdminUIEnv>,
  deps: AdminImagesRouteDeps,
): void {
  /**
   * Admins and account owners only. An owner is pinned to their own account
   * (the selection cookie is ignored, an explicit other account is 403).
   */
  const requireAccess: MiddlewareHandler<AdminUIEnv> = async (c, next) => {
    if (c.var.isAdmin === true) return next();
    return (await ownerAccountId(c)) === undefined
      ? new Response("Forbidden", { status: 403 })
      : next();
  };

  /** The owner's account id for a non-admin caller; undefined when denied. */
  async function ownerAccountId(
    c: Context<AdminUIEnv>,
    explicit?: string,
  ): Promise<string | undefined> {
    if (!deps.callerScopeResolver) return undefined;
    const actor = resolveAccountActor(
      await deps.callerScopeResolver(c.var.userEmail, false),
      {
        accountId: explicit,
        account: c.req.query("account"),
        accountIdQuery: c.req.query("accountId"),
      },
    );
    return actor.kind === "owner" ? actor.accountId : undefined;
  }

  const call = <T>(
    c: Context<AdminUIEnv>,
    method: string,
    path: string,
    body?: unknown,
  ) => callImagesApi<T>(deps.api, c.req.header("cookie"), method, path, body);

  async function scopeOf(c: Context<AdminUIEnv>, form?: FormData) {
    const accounts = await deps.accounts.listWithCounts().catch(() => []);
    const explicit = (form ? field(form, "accountId") : "") || undefined;
    if (c.var.isAdmin !== true) {
      const own = await ownerAccountId(c, explicit);
      return {
        accountId: own,
        accountName: accounts.find((a) => a.id === own)?.name,
        unknown: false,
        denied: own === undefined,
      };
    }
    const accountId = selectedSingleAdminAccountId(
      c,
      accounts,
      deps.accountCookieName,
      explicit,
    );
    return {
      accountId,
      accountName: accounts.find((a) => a.id === accountId)?.name,
      unknown: isUnknownAccountId(accounts, explicit),
      denied: false,
    };
  }

  const forbidden = () => new Response("Forbidden", { status: 403 });
  const noAccount = () => new Response("No account selected", { status: 404 });

  async function renderPage(
    c: Context<AdminUIEnv>,
    kind: "registries" | "images",
    form?: FormData,
    flash: { error?: string; status?: number } = {},
  ): Promise<Response> {
    const { accountId, accountName, denied } = await scopeOf(c, form);
    if (denied) return forbidden();
    if (!accountId) return noAccount();
    const base = `/accounts/${encodeURIComponent(accountId)}`;
    const regs = await call<{ registries: RegistryRow[] }>(
      c,
      "GET",
      `${base}/registries`,
    );
    const imgs =
      kind === "images"
        ? await call<{ images: ImageRow[] }>(c, "GET", `${base}/images`)
        : undefined;
    const failed = !regs.ok ? regs : imgs && !imgs.ok ? imgs : undefined;
    const noticeKey = c.req.query("notice");
    const common = {
      userEmail: c.var.userEmail,
      isAdmin: c.var.isAdmin === true,
      ...(deps.settingsNav ? { nav: deps.settingsNav } : {}),
      accountId,
      ...(accountName ? { accountName } : {}),
      ...(flash.error || failed?.error
        ? { error: flash.error ?? failed?.error }
        : {}),
      ...(noticeKey && NOTICES[noticeKey]
        ? { notice: NOTICES[noticeKey] }
        : {}),
    };
    const registries = regs.data?.registries ?? [];
    const content =
      kind === "registries"
        ? renderRegistriesPage({ ...common, registries })
        : renderImagesPage({
            ...common,
            registries,
            images: imgs?.data?.images ?? [],
            ...(deps.latestVersion
              ? { latestVersion: deps.latestVersion }
              : {}),
          });
    const status = flash.status ?? (failed ? failed.status : 200);
    return deps.html(content, { status });
  }

  async function mutate(
    c: Context<AdminUIEnv>,
    kind: "registries" | "images",
    notice: string,
    run: (
      base: string,
      form: FormData,
    ) => Promise<ApiResult<unknown>> | ApiResult<unknown>,
  ): Promise<Response> {
    const form = await c.req.formData().catch(() => new FormData());
    const { accountId, unknown, denied } = await scopeOf(c, form);
    if (denied) return forbidden();
    if (unknown || !accountId) return noAccount();
    const r = await run(`/accounts/${encodeURIComponent(accountId)}`, form);
    if (!r.ok) {
      // Re-render without echoing any submitted value (credential included).
      return renderPage(c, kind, form, {
        error: r.error,
        status: r.status >= 400 ? r.status : 400,
      });
    }
    const path =
      kind === "registries" ? ADMIN_REGISTRIES_PATH : ADMIN_IMAGES_PATH;
    return c.redirect(
      `${path}?notice=${notice}&accountId=${encodeURIComponent(accountId)}`,
      302,
    );
  }

  app.get(ADMIN_REGISTRIES_PATH, deps.requireAuth, requireAccess, (c) =>
    renderPage(c, "registries"),
  );
  app.get(ADMIN_IMAGES_PATH, deps.requireAuth, requireAccess, (c) =>
    renderPage(c, "images"),
  );

  app.post(ADMIN_REGISTRIES_PATH, deps.requireAuth, requireAccess, (c) =>
    mutate(c, "registries", "registry-added", (base, form) => {
      const prefix = field(form, "repositoryPrefix");
      // The credential is passed through untrimmed-but-nonempty, once.
      const credential = form.get("credential")?.toString() ?? "";
      return call(c, "POST", `${base}/registries`, {
        name: field(form, "name"),
        host: field(form, "host"),
        ...(prefix ? { repositoryPrefix: prefix } : {}),
        ...(credential ? { credential } : {}),
      });
    }),
  );

  app.post(
    `${ADMIN_REGISTRIES_PATH}/:id/delete`,
    deps.requireAuth,
    requireAccess,
    (c) =>
      mutate(c, "registries", "registry-deleted", (base) =>
        call(
          c,
          "DELETE",
          `${base}/registries/${encodeURIComponent(c.req.param("id"))}`,
        ),
      ),
  );

  app.post(
    `${ADMIN_REGISTRIES_PATH}/:id/credential`,
    deps.requireAuth,
    requireAccess,
    (c) =>
      mutate(c, "registries", "registry-credential-updated", (base, form) => {
        // Forwarded once, as entered; an empty value is refused, not cleared.
        const credential = form.get("credential")?.toString() ?? "";
        if (!credential) {
          return {
            ok: false,
            status: 400,
            error: "Enter a credential, or use Clear credential.",
          };
        }
        return call(
          c,
          "PUT",
          `${base}/registries/${encodeURIComponent(c.req.param("id"))}/credential`,
          { credential },
        );
      }),
  );

  app.post(
    `${ADMIN_REGISTRIES_PATH}/:id/credential/clear`,
    deps.requireAuth,
    requireAccess,
    (c) =>
      mutate(c, "registries", "registry-credential-cleared", (base) =>
        call(
          c,
          "PUT",
          `${base}/registries/${encodeURIComponent(c.req.param("id"))}/credential`,
          { credential: null },
        ),
      ),
  );

  app.post(ADMIN_IMAGES_PATH, deps.requireAuth, requireAccess, (c) =>
    mutate(c, "images", "image-added", (base, form) =>
      call(c, "POST", `${base}/images`, {
        registryId: field(form, "registryId"),
        repository: field(form, "repository"),
        tag: field(form, "tag"),
      }),
    ),
  );

  app.post(
    `${ADMIN_IMAGES_PATH}/:id/re-resolve`,
    deps.requireAuth,
    requireAccess,
    (c) =>
      mutate(c, "images", "image-resolved", (base) =>
        call(
          c,
          "POST",
          `${base}/images/${encodeURIComponent(c.req.param("id"))}/re-resolve`,
        ),
      ),
  );

  app.post(
    `${ADMIN_IMAGES_PATH}/:id/delete`,
    deps.requireAuth,
    requireAccess,
    (c) =>
      mutate(c, "images", "image-deleted", (base) =>
        call(
          c,
          "DELETE",
          `${base}/images/${encodeURIComponent(c.req.param("id"))}`,
        ),
      ),
  );
}
