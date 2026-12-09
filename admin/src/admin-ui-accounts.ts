/**
 * admin/src/admin-ui-accounts.ts
 * GET/POST /admin/accounts[/:id] — platform-admin account management
 * (SSP-5.2). Admin only (403 otherwise), independent of the self-serve
 * setting. Status and trial edits go through AccountLifecycle (SSP-8.2), so
 * suspend locks down the account's crons and reactivate restores them.
 */

import type { Context, Hono, MiddlewareHandler } from "hono";
import { normalizeEmail } from "./account-email.ts";
import type { AccountInviteService } from "./account-invites.ts";
import type { AccountLifecycle } from "./account-lifecycle.ts";
import {
  AccountMemberNotFoundError,
  type AccountMemberService,
  LastOwnerError,
} from "./account-members.ts";
import type { AccountService } from "./accounts.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import {
  type AccountAgentRef,
  ADMIN_ACCOUNTS_PATH,
  renderAccountDetailPage,
  renderAccountsListPage,
} from "./admin-ui-accounts-pages.ts";
import type { SettingsNav } from "./admin-ui-settings-layout.ts";
import { reconcileAgentAfterAccountChange } from "./agent-account-assignment.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import type { AgentService } from "./agents.ts";
import {
  auditAccountChange,
  auditMemberChange,
} from "./audit-membership-detail.ts";
import { auditDetail } from "./audit-middleware.ts";
import { UnprocessableEntityError } from "./errors.ts";

export interface AdminAccountsRouteDeps {
  /**
   * @deprecated Ignored: these routes no longer depend on the self-serve
   * setting. Kept optional so existing callers keep compiling.
   */
  enabled?: boolean;
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  accounts: Pick<
    AccountService,
    "listWithCounts" | "getWithCounts" | "listAgents"
  >;
  /** SSP-8.2: account edits + status transitions (cron lockdown/restore). */
  lifecycle: Pick<AccountLifecycle, "update">;
  members: Pick<
    AccountMemberService,
    "listByAccount" | "getByEmail" | "add" | "remove" | "promote" | "demote"
  >;
  invites: Pick<AccountInviteService, "listPending">;
  /** SSP-5.3: assign/unassign agents (admin only). */
  agents: Pick<AgentService, "getDetail" | "updateFields">;
  provisioner: Pick<AgentProvisioner, "reconcile">;
  /** Settings sidebar nav (SGL-2.3). */
  settingsNav?: SettingsNav;
  html: (content: string, opts?: { status?: number }) => Response;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_NAME_LENGTH = 100;

export function registerAdminAccountsRoutes(
  app: Hono<AdminUIEnv>,
  deps: AdminAccountsRouteDeps,
): void {
  const notFound = () => new Response("Not Found", { status: 404 });
  const forbidden = () => new Response("Forbidden", { status: 403 });

  const requireAdmin: MiddlewareHandler<AdminUIEnv> = async (c, next) =>
    c.var.isAdmin === true ? next() : forbidden();

  app.get(ADMIN_ACCOUNTS_PATH, deps.requireAuth, requireAdmin, async (c) => {
    const accounts = await deps.accounts.listWithCounts();
    const owners = new Map<string, string[]>();
    await Promise.all(
      accounts.map(async (a) => {
        const members = await deps.members.listByAccount(a.id);
        owners.set(
          a.id,
          members.filter((m) => m.role === "owner").map((m) => m.email),
        );
      }),
    );
    return deps.html(
      renderAccountsListPage({
        userEmail: c.var.userEmail,
        accounts,
        owners,
        ...(deps.settingsNav ? { nav: deps.settingsNav } : {}),
      }),
    );
  });

  async function renderDetail(
    c: Context<AdminUIEnv>,
    id: string,
    error?: string,
    status = 200,
  ): Promise<Response> {
    const account = await deps.accounts.getWithCounts(id);
    if (!account) return notFound();
    const [agents, members, invites] = await Promise.all([
      deps.accounts.listAgents(id),
      deps.members.listByAccount(id),
      deps.invites.listPending(id),
    ]);
    return deps.html(
      renderAccountDetailPage({
        userEmail: c.var.userEmail,
        account,
        agents: agents as AccountAgentRef[],
        members,
        invites,
        error,
        ...(deps.settingsNav ? { nav: deps.settingsNav } : {}),
      }),
      { status },
    );
  }

  app.get(`${ADMIN_ACCOUNTS_PATH}/:id`, deps.requireAuth, requireAdmin, (c) =>
    renderDetail(c, c.req.param("id")),
  );

  /**
   * Admin POST action: 404 for unknown account, runs `run` with the form,
   * 302 back to the detail page on success, re-renders with the error on a
   * known failure.
   */
  function action(
    path: string,
    run: (args: {
      c: Context<AdminUIEnv>;
      id: string;
      form: FormData;
      /** Snapshot of the account before the action. */
      before: Record<string, unknown>;
    }) => Promise<string | undefined>,
  ): void {
    app.post(
      `${ADMIN_ACCOUNTS_PATH}/:id/${path}`,
      deps.requireAuth,
      requireAdmin,
      async (c) => {
        const id = c.req.param("id");
        const existing = await deps.accounts.getWithCounts(id);
        if (!existing) return notFound();
        const before = { ...existing } as Record<string, unknown>;
        let form = new FormData();
        try {
          form = await c.req.formData();
        } catch {
          // malformed body — treated as empty fields below
        }
        try {
          const error = await run({ c, id, form, before });
          if (error) return renderDetail(c, id, error, 400);
        } catch (err) {
          if (err instanceof LastOwnerError) {
            return renderDetail(
              c,
              id,
              "Cannot remove or demote the last owner of the account.",
              400,
            );
          }
          if (err instanceof AccountMemberNotFoundError) {
            return renderDetail(c, id, "Member not found.", 404);
          }
          throw err;
        }
        return c.redirect(`${ADMIN_ACCOUNTS_PATH}/${id}`, 302);
      },
    );
  }

  const field = (form: FormData, name: string) =>
    (form.get(name)?.toString() ?? "").trim();

  action("update", async ({ c, id, form, before }) => {
    const name = field(form, "name");
    if (!name) return "Account name is required.";
    if (name.length > MAX_NAME_LENGTH) {
      return `Account name must be at most ${MAX_NAME_LENGTH} characters.`;
    }
    const maxRaw = field(form, "maxAgents");
    const maxAgents = Number(maxRaw);
    if (maxRaw === "" || !Number.isInteger(maxAgents) || maxAgents < 0) {
      return "Max agents must be a non-negative integer.";
    }
    const trialRaw = field(form, "trialExpiresAt");
    let trialExpiresAt: Date | null = null;
    if (trialRaw) {
      trialExpiresAt = new Date(trialRaw);
      if (Number.isNaN(trialExpiresAt.getTime())) {
        return "Trial expiry must be a valid date.";
      }
    }
    const data = {
      name,
      maxAgents,
      plan: field(form, "plan") || null,
      trialExpiresAt,
    };
    await deps.lifecycle.update(id, data);
    auditAccountChange(c, before, data, [
      "name",
      "maxAgents",
      "plan",
      "trialExpiresAt",
    ]);
    return undefined;
  });

  action("suspend", async ({ c, id, before }) => {
    await deps.lifecycle.update(id, { status: "suspended" });
    auditAccountChange(c, before, { status: "suspended" }, ["status"]);
    return undefined;
  });

  action("reactivate", async ({ c, id, before }) => {
    try {
      await deps.lifecycle.update(id, { status: "active" });
      auditAccountChange(c, before, { status: "active" }, ["status"]);
    } catch (err) {
      if (err instanceof UnprocessableEntityError) return err.message;
      throw err;
    }
    return undefined;
  });

  /** SSP-5.3: set (accountId) or clear (null) Agent.accountId, then reconcile. */
  async function setAgentAccount(
    agentId: string,
    accountId: string | null,
  ): Promise<undefined> {
    const updated = await deps.agents.updateFields(agentId, { accountId });
    // The change is committed; a reconcile failure is logged, not surfaced as
    // a form error (the next reconcile pass converges the workload).
    const warning = await reconcileAgentAfterAccountChange(
      deps.provisioner,
      updated,
    );
    if (warning) console.warn(`[admin-accounts] ${agentId}: ${warning}`);
    return undefined;
  }

  action("agents/assign", async ({ c, id, form }) => {
    const agentId = field(form, "agentId");
    if (!agentId) return "Agent ID is required.";
    if (!(await deps.agents.getDetail(agentId))) {
      return `Agent ${agentId} not found.`;
    }
    auditDetail(c, { ids: [agentId] });
    return setAgentAccount(agentId, id);
  });

  action("agents/unassign", async ({ c, id, form }) => {
    const agentId = field(form, "agentId");
    const agent = await deps.agents.getDetail(agentId);
    if (!agent || agent.accountId !== id) {
      return "Agent is not assigned to this account.";
    }
    auditDetail(c, { ids: [agentId] });
    return setAgentAccount(agentId, null);
  });

  action("members/add", async ({ c, id, form }) => {
    const email = normalizeEmail(field(form, "email"));
    if (!EMAIL_RE.test(email)) return "Enter a valid email address.";
    if (await deps.members.getByEmail(email)) {
      return "That email already belongs to an account.";
    }
    const role = field(form, "role") === "owner" ? "owner" : "member";
    await deps.members.add(id, email, role);
    auditMemberChange(c, { member: email, before: null, after: role });
    return undefined;
  });

  for (const [op, after] of [
    ["remove", null],
    ["promote", "owner"],
    ["demote", "member"],
  ] as const) {
    action(`members/${op}`, async ({ c, id, form }) => {
      const email = field(form, "email");
      const held = (await deps.members.getByEmail(email))?.role ?? null;
      await deps.members[op](id, email);
      auditMemberChange(c, { member: email, before: held, after });
      return undefined;
    });
  }
}
