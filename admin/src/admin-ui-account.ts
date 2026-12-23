/**
 * admin/src/admin-ui-account.ts
 * GET/POST /admin/account — account management (SSP-3.2): name, quota,
 * members, pending invites. Owners manage; members are read-only.
 *
 * Registered into admin-ui.ts's app via registerAccountRoutes(). Every route
 * 404s for signed-in users with no account. Independent of the self-serve
 * setting.
 */

import type { Context, Hono, MiddlewareHandler } from "hono";
import { normalizeEmail } from "./account-email.ts";
import type { AccountInviteService } from "./account-invites.ts";
import {
  AccountMemberNotFoundError,
  type AccountMemberService,
  LastOwnerError,
} from "./account-members.ts";
import type { Account, AccountService } from "./accounts.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import { ACCOUNT_PATH, renderAccountPage } from "./admin-ui-account-pages.ts";
import type { SettingsNav } from "./admin-ui-settings-layout.ts";
import {
  auditAccountChange,
  auditAccountTarget,
  auditMemberChange,
} from "./audit-membership-detail.ts";

export interface AccountRouteDeps {
  /**
   * @deprecated Ignored: these routes no longer depend on the self-serve
   * setting. Kept optional so existing callers keep compiling.
   */
  enabled?: boolean;
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  accounts: Pick<AccountService, "getByMemberEmail" | "update" | "countAgents">;
  members: Pick<
    AccountMemberService,
    "listByAccount" | "getByEmail" | "remove" | "promote" | "demote"
  >;
  invites: Pick<AccountInviteService, "create" | "listPending" | "revoke">;
  /** Settings sidebar nav (SGL-2.3). */
  settingsNav?: SettingsNav;
  html: (content: string, opts?: { status?: number }) => Response;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_NAME_LENGTH = 100;

export function registerAccountRoutes(
  app: Hono<AdminUIEnv>,
  deps: AccountRouteDeps,
): void {
  const notFound = () => new Response("Not Found", { status: 404 });

  async function render(
    c: Context<AdminUIEnv>,
    account: Account,
    isOwner: boolean,
    error?: string,
    status = 200,
  ): Promise<Response> {
    const [members, invites, agentCount] = await Promise.all([
      deps.members.listByAccount(account.id),
      deps.invites.listPending(account.id),
      deps.accounts.countAgents(account.id),
    ]);
    return deps.html(
      renderAccountPage({
        userEmail: c.var.userEmail,
        account,
        agentCount,
        members,
        invites,
        isOwner,
        error,
        isAdmin: c.var.isAdmin === true,
        ...(deps.settingsNav ? { nav: deps.settingsNav } : {}),
      }),
      { status },
    );
  }

  /** Resolves the caller's account + role, or a 404 Response. */
  async function resolve(
    c: Context<AdminUIEnv>,
  ): Promise<{ account: Account; isOwner: boolean } | Response> {
    const account = await deps.accounts.getByMemberEmail(c.var.userEmail);
    if (!account) return notFound();
    const me = await deps.members.getByEmail(c.var.userEmail);
    // Plain members never see the Account page; admins with an account may.
    if (me?.role !== "owner" && c.var.isAdmin !== true) return notFound();
    return { account, isOwner: me?.role === "owner" };
  }

  app.get(ACCOUNT_PATH, deps.requireAuth, async (c) => {
    const ctx = await resolve(c);
    if (ctx instanceof Response) return ctx;
    return render(c, ctx.account, ctx.isOwner);
  });

  /**
   * Shared shape for owner-only POST actions: resolve + 403 for non-owners,
   * read one form field, run the action, 302 back on success, or re-render
   * with the error and a 4xx on a known failure.
   */
  function ownerAction(
    path: string,
    field: "email" | "name",
    run: (args: {
      c: Context<AdminUIEnv>;
      account: Account;
      value: string;
      userEmail: string;
    }) => Promise<string | undefined>,
  ): void {
    app.post(`${ACCOUNT_PATH}/${path}`, deps.requireAuth, async (c) => {
      const ctx = await resolve(c);
      if (ctx instanceof Response) return ctx;
      auditAccountTarget(c, ctx.account.id);
      if (!ctx.isOwner) return new Response("Forbidden", { status: 403 });

      let value = "";
      try {
        const form = await c.req.formData();
        value = (form.get(field)?.toString() ?? "").trim();
      } catch {
        // malformed body — treated as an empty value below
      }

      try {
        const error = await run({
          c,
          account: ctx.account,
          value,
          userEmail: c.var.userEmail,
        });
        if (error) return render(c, ctx.account, true, error, 400);
      } catch (err) {
        if (err instanceof LastOwnerError) {
          return render(
            c,
            ctx.account,
            true,
            "Cannot remove or demote the last owner of the account.",
            400,
          );
        }
        if (err instanceof AccountMemberNotFoundError) {
          return render(c, ctx.account, true, "Member not found.", 404);
        }
        throw err;
      }
      return c.redirect(ACCOUNT_PATH, 302);
    });
  }

  ownerAction("invite", "email", async ({ c, account, value, userEmail }) => {
    if (!EMAIL_RE.test(value)) return "Enter a valid email address.";
    if (await deps.members.getByEmail(value)) {
      return "That email already belongs to an account.";
    }
    auditMemberChange(c, { member: normalizeEmail(value) });
    await deps.invites.create(account.id, value, normalizeEmail(userEmail));
    return undefined;
  });

  ownerAction("invites/revoke", "email", async ({ c, account, value }) => {
    auditMemberChange(c, { member: normalizeEmail(value) });
    await deps.invites.revoke(account.id, value);
    return undefined;
  });

  ownerAction("members/remove", "email", async ({ c, account, value }) => {
    const held = (await deps.members.getByEmail(value))?.role ?? null;
    await deps.members.remove(account.id, value);
    auditMemberChange(c, { member: value, before: held, after: null });
    return undefined;
  });

  ownerAction("members/promote", "email", async ({ c, account, value }) => {
    const held = (await deps.members.getByEmail(value))?.role ?? null;
    await deps.members.promote(account.id, value);
    auditMemberChange(c, { member: value, before: held, after: "owner" });
    return undefined;
  });

  ownerAction("members/demote", "email", async ({ c, account, value }) => {
    const held = (await deps.members.getByEmail(value))?.role ?? null;
    await deps.members.demote(account.id, value);
    auditMemberChange(c, { member: value, before: held, after: "member" });
    return undefined;
  });

  ownerAction("rename", "name", async ({ c, account, value }) => {
    if (!value) return "Account name is required.";
    if (value.length > MAX_NAME_LENGTH) {
      return `Account name must be at most ${MAX_NAME_LENGTH} characters.`;
    }
    const before = { name: account.name };
    await deps.accounts.update(account.id, { name: value });
    auditAccountChange(c, before, { name: value }, ["name"]);
    return undefined;
  });
}
