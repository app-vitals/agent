/**
 * admin/src/admin-ui-allowed-services.ts
 * GET/POST /admin/settings/allowed-services: the account service allowlist
 * page (AENV-2.4). A thin UI over AllowedServiceAdder and
 * AccountServiceAllowlist (the services behind the AENV-2.3 API). Platform
 * platform admins (any account) and account owners (their own account only);
 * everyone else gets 403.
 *
 * Adding is lookup (GET ?ref=&lookup=1, resolves the digest, stores nothing)
 * then confirm (POST /add, which fails if the tag moved since the lookup).
 * Suggestions and add-to-allowlist links only pre-fill ?ref=.
 */

import type { Context, Hono, MiddlewareHandler } from "hono";
import {
  type AllowedServiceAdder,
  SUGGESTED_SERVICES,
} from "./account-allowed-services.ts";
import type { AccountRegistryService } from "./account-images.ts";
import type { AccountServiceAllowlist } from "./account-service-allowlist.ts";
import type { AccountMemberService } from "./account-members.ts";
import type { AccountService } from "./accounts.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import {
  isUnknownAccountId,
  selectedSingleAdminAccountId,
} from "./admin-ui-account-selection.ts";
import {
  ADMIN_ALLOWED_SERVICES_PATH as BASE,
  type AllowedServicePreview,
  type AllowedServicesPageOpts,
  renderAllowedServicesPage,
} from "./admin-ui-allowed-services-pages.ts";
import type { SettingsNav } from "./admin-ui-settings-layout.ts";
import { parseImageReference } from "./allowed-service-reference.ts";
import { stageConfigAudit } from "./audit-config-detail.ts";
import { ApiError } from "./errors.ts";

export interface AdminAllowedServicesRouteDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  allowlist: Pick<AccountServiceAllowlist, "list" | "remove">;
  adder: Pick<AllowedServiceAdder, "resolve" | "add">;
  registries: Pick<AccountRegistryService, "list">;
  accounts: Pick<AccountService, "listWithCounts" | "getByMemberEmail">;
  members: Pick<AccountMemberService, "getByEmail">;
  /** Navbar account cookie name; the page follows that selection. */
  accountCookieName?: string;
  settingsNav?: SettingsNav;
  html: (content: string, opts?: { status?: number }) => Response;
}

const NOTICES: Record<string, string> = {
  added: "Image approved.",
  removed: "Image removed from the allowlist.",
};

const forbidden = () => new Response("Forbidden", { status: 403 });

interface Flash {
  error?: string;
  notice?: string;
  status?: number;
  reference?: string;
  preview?: AllowedServicePreview;
}

export function registerAdminAllowedServicesRoutes(
  app: Hono<AdminUIEnv>,
  deps: AdminAllowedServicesRouteDeps,
): void {
  async function renderPage(
    c: Context<AdminUIEnv>,
    accountId: string,
    accounts: readonly { id: string; name: string }[],
    flash: Flash = {},
  ): Promise<Response> {
    const [entries, registries] = await Promise.all([
      deps.allowlist.list(accountId),
      deps.registries.list(accountId),
    ]);
    const hostOf = new Map(registries.map((r) => [r.id, r.host]));
    const opts: AllowedServicesPageOpts = {
      userEmail: c.var.userEmail,
      isAdmin: c.var.isAdmin === true,
      ...(deps.settingsNav ? { nav: deps.settingsNav } : {}),
      accountOptions: accounts.map((a) => ({ value: a.id, label: a.name })),
      accountId,
      entries: entries.map((e) => ({
        id: e.id,
        registryHost: hostOf.get(e.registryId) ?? "",
        repository: e.repository,
        tag: e.tag,
        digest: e.digest,
        scanStatus: e.scanStatus,
        approvedBy: e.approvedBy,
      })),
      registries: registries.map((r) => ({
        id: r.id,
        name: r.name,
        host: r.host,
      })),
      suggestions: SUGGESTED_SERVICES,
      ...(flash.reference !== undefined ? { reference: flash.reference } : {}),
      ...(flash.preview ? { preview: flash.preview } : {}),
      ...(flash.error ? { error: flash.error } : {}),
      ...(flash.notice ? { notice: flash.notice } : {}),
    };
    return deps.html(renderAllowedServicesPage(opts), {
      status: flash.status ?? 200,
    });
  }

  /**
   * The account being edited, or a Response (403 / 404). Admins pick any
   * account; an owner is confined to their own and never sees the others.
   */
  async function resolveAccount(
    c: Context<AdminUIEnv>,
    requested: string | undefined,
    strict: boolean,
  ) {
    if (c.var.isAdmin !== true) {
      const me = await deps.members.getByEmail(c.var.userEmail);
      if (me?.role !== "owner") return forbidden();
      const own = await deps.accounts.getByMemberEmail(c.var.userEmail);
      if (!own) return forbidden();
      if (requested && requested !== own.id) return forbidden();
      return {
        accountId: own.id,
        accounts: [{ id: own.id, name: own.name }],
      };
    }
    const accounts = await deps.accounts.listWithCounts();
    if (strict && isUnknownAccountId(accounts, requested)) {
      return new Response("Account not found", { status: 404 });
    }
    const accountId = selectedSingleAdminAccountId(
      c,
      accounts,
      deps.accountCookieName,
      requested || undefined,
    );
    if (!accountId) return new Response("No accounts", { status: 404 });
    return { accountId, accounts };
  }

  app.get(BASE, deps.requireAuth, async (c) => {
    const ctx = await resolveAccount(
      c,
      c.req.query("account")?.trim() ?? c.req.query("accountId")?.trim(),
      false,
    );
    if (ctx instanceof Response) return ctx;
    const { accountId, accounts } = ctx;
    const key = c.req.query("notice");
    const notice = key ? NOTICES[key] : undefined;
    const ref = c.req.query("ref")?.trim();
    if (!ref || c.req.query("lookup") !== "1") {
      return renderPage(c, accountId, accounts, {
        ...(notice ? { notice } : {}),
        ...(ref !== undefined ? { reference: ref } : {}),
      });
    }
    const parsed = parseImageReference(ref);
    if (!parsed.ok) {
      return renderPage(c, accountId, accounts, {
        error: parsed.error,
        reference: ref,
        status: 422,
      });
    }
    const registry = (await deps.registries.list(accountId)).find(
      (r) => r.host === parsed.reference.host,
    );
    if (!registry) {
      return renderPage(c, accountId, accounts, {
        error: `This account has no registry for ${parsed.reference.host}.`,
        reference: ref,
        status: 422,
      });
    }
    try {
      const resolved = await deps.adder.resolve(accountId, {
        registryId: registry.id,
        repository: parsed.reference.repository,
        tag: parsed.reference.tag,
      });
      return renderPage(c, accountId, accounts, {
        reference: ref,
        preview: { ...resolved, registryId: registry.id },
      });
    } catch (err) {
      if (err instanceof ApiError && err.statusCode < 600) {
        return renderPage(c, accountId, accounts, {
          error: err.message,
          reference: ref,
          status: err.statusCode,
        });
      }
      throw err;
    }
  });

  /** Runs a write; ApiErrors render inline, success redirects with a notice. */
  async function mutate(
    c: Context<AdminUIEnv>,
    notice: string,
    run: (accountId: string, form: FormData) => Promise<void>,
  ): Promise<Response> {
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      form = new FormData();
    }
    const field = (n: string) => (form.get(n)?.toString() ?? "").trim();
    const ctx = await resolveAccount(c, field("accountId"), true);
    if (ctx instanceof Response) return ctx;
    const { accountId, accounts } = ctx;
    try {
      await run(accountId, form);
    } catch (err) {
      if (err instanceof ApiError && err.statusCode < 600) {
        return renderPage(c, accountId, accounts, {
          error: err.message,
          status: err.statusCode,
        });
      }
      throw err;
    }
    const qs = new URLSearchParams({ account: accountId, notice });
    return c.redirect(`${BASE}?${qs}`, 302);
  }

  app.post(`${BASE}/add`, deps.requireAuth, (c) =>
    mutate(c, "added", async (accountId, form) => {
      const field = (n: string) => (form.get(n)?.toString() ?? "").trim();
      const digest = field("digest");
      const entry = await deps.adder.add(accountId, {
        registryId: field("registryId"),
        repository: field("repository"),
        tag: field("tag"),
        approvedBy: c.var.userEmail,
        ...(digest ? { expectedDigest: digest } : {}),
      });
      stageConfigAudit(
        c,
        { keys: ["allowedService"], ids: [entry.id] },
        { accountId, targetId: entry.id },
      );
    }),
  );

  app.post(`${BASE}/delete`, deps.requireAuth, (c) =>
    mutate(c, "removed", async (accountId, form) => {
      const id = (form.get("id")?.toString() ?? "").trim();
      stageConfigAudit(
        c,
        { keys: ["allowedService"], ids: [id] },
        { accountId, targetId: id },
      );
      await deps.allowlist.remove(accountId, id);
    }),
  );
}
