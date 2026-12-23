/**
 * admin/src/admin-ui-accounts-pages.ts
 * Render functions for the platform-admin All accounts pages (SSP-5.2). Pure
 * string -> string; routes live in admin-ui-accounts.ts.
 */

import type { AccountInvite } from "./account-invites.ts";
import type { AccountMember } from "./account-members.ts";
import type { AccountWithCounts } from "./accounts.ts";
import { REMOVE_MEMBER_CONFIRM } from "./admin-ui-account-pages.ts";
import { renderHelpTip } from "./admin-ui-help-catalogue.ts";
import { renderAdminPage } from "./admin-ui-layout.ts";
import {
  buildSettingsNav,
  renderSettingsLayout,
  type SettingsNav,
} from "./admin-ui-settings-layout.ts";
import { escapeHtml } from "./admin-ui-styles.ts";

export const ADMIN_ACCOUNTS_PATH: string = "/admin/accounts";

export interface AccountAgentRef {
  id: string;
  name: string;
}

function dateOnly(d: Date | null | undefined): string {
  return d ? new Date(d).toISOString().slice(0, 10) : "";
}

function statusBadge(status: string): string {
  const cls =
    status === "active"
      ? "badge-green"
      : status === "suspended"
        ? "badge-red"
        : "badge-gray";
  return `<span class="badge ${cls}">${escapeHtml(status)}</span>`;
}

interface AccountsListPageOpts {
  userEmail: string;
  accounts: AccountWithCounts[];
  /** accountId -> owner emails. */
  owners: Map<string, string[]>;
  /** Account selected in the navbar; its row is marked. */
  selectedAccountId?: string;
  /** Settings sidebar nav; defaults to the base Account/All accounts nav. */
  nav?: SettingsNav;
}

export function renderAccountsListPage(opts: AccountsListPageOpts): string {
  const rows =
    opts.accounts.length === 0
      ? `<tr><td colspan="8" class="empty-state">No accounts.</td></tr>`
      : opts.accounts
          .map((a) => {
            const owners = opts.owners.get(a.id) ?? [];
            const selected = a.id === opts.selectedAccountId;
            return `<tr${selected ? ' class="selected-account" aria-current="true"' : ""}>
    <td><a href="${ADMIN_ACCOUNTS_PATH}/${escapeHtml(a.id)}" class="agent-link">${escapeHtml(a.name)}</a>${selected ? ' <span class="badge badge-green">Selected</span>' : ""}</td>
    <td>${owners.length ? owners.map(escapeHtml).join(", ") : "—"}</td>
    <td>${a.memberCount}</td>
    <td>${a.agentCount} / ${a.maxAgents}</td>
    <td>${statusBadge(a.status)}</td>
    <td>${a.trialExpiresAt ? escapeHtml(dateOnly(a.trialExpiresAt)) : "—"}</td>
    <td>${escapeHtml(dateOnly(a.createdAt))}</td>
    <td><a href="${ADMIN_ACCOUNTS_PATH}/${escapeHtml(a.id)}" class="btn btn-secondary" style="font-size:12px;padding:4px 10px">Manage</a></td>
  </tr>`;
          })
          .join("\n");

  return renderAdminPage({
    title: "All accounts — Shipwright Admin",
    body: renderSettingsLayout({
      userName: opts.userEmail,
      title: "All accounts",
      nav: opts.nav ?? buildSettingsNav({ accounts: true }),
      active: ADMIN_ACCOUNTS_PATH,
      toolbarPath: "/admin/settings",
      isAdmin: true,
      body: `<div class="card">
      <table class="data-table">
        <thead><tr><th>Name</th><th>Owner</th><th>Members</th><th>Agents</th><th>Status${renderHelpTip("account-status", "Status")}</th><th>Trial expires${renderHelpTip("account-trial-expires", "Trial expires")}</th><th>Created</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`,
    }),
  });
}

interface AccountDetailPageOpts {
  userEmail: string;
  account: AccountWithCounts;
  agents: AccountAgentRef[];
  members: AccountMember[];
  invites: AccountInvite[];
  error?: string;
  /** Settings sidebar nav; defaults to the base Account/All accounts nav. */
  nav?: SettingsNav;
}

function postForm(
  accountId: string,
  action: string,
  fields: Record<string, string>,
  label: string,
  danger = false,
  confirmText?: string,
): string {
  const onsubmit = confirmText
    ? ` onsubmit="return confirm('${confirmText}')"`
    : "";
  const hidden = Object.entries(fields)
    .map(
      ([k, v]) =>
        `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`,
    )
    .join("");
  return `<form method="POST" action="${ADMIN_ACCOUNTS_PATH}/${escapeHtml(accountId)}/${action}"${onsubmit} style="display:inline;margin:0">${hidden}
    <button type="submit" class="btn ${danger ? "btn-danger" : "btn-secondary"}" style="font-size:12px;padding:4px 10px">${label}</button>
  </form>`;
}

export function renderAccountDetailPage(opts: AccountDetailPageOpts): string {
  const { account } = opts;
  const id = account.id;
  const base = `${ADMIN_ACCOUNTS_PATH}/${escapeHtml(id)}`;
  const errorHtml = opts.error
    ? `<div class="alert alert-error">${escapeHtml(opts.error)}</div>`
    : "";

  const statusAction =
    account.status === "active"
      ? `<div class="settings-danger-zone">
      <div class="settings-section-title">Danger zone</div>
      <p class="help-text">Suspending locks down this account's crons until it is reactivated.</p>
      ${postForm(id, "suspend", {}, "Suspend", true)}
    </div>`
      : `<div class="card">${postForm(id, "reactivate", {}, "Reactivate")}</div>`;

  const memberRows = opts.members
    .map(
      (m) => `<tr>
    <td>${escapeHtml(m.email)}</td>
    <td><span class="badge ${m.role === "owner" ? "badge-purple" : "badge-gray"}">${escapeHtml(m.role)}</span></td>
    <td style="text-align:right">${[
      m.role === "owner"
        ? postForm(id, "members/demote", { email: m.email }, "Demote")
        : postForm(id, "members/promote", { email: m.email }, "Make owner"),
      postForm(
        id,
        "members/remove",
        { email: m.email },
        "Remove",
        true,
        REMOVE_MEMBER_CONFIRM,
      ),
    ].join(" ")}</td>
  </tr>`,
    )
    .join("\n");

  const agentRows =
    opts.agents.length === 0
      ? `<tr><td colspan="1" class="empty-state">No agents.</td></tr>`
      : opts.agents
          .map(
            (a) =>
              `<tr><td><a href="/admin/agents/${escapeHtml(a.id)}" class="agent-link">${escapeHtml(a.name)}</a></td></tr>`,
          )
          .join("\n");

  const inviteRows =
    opts.invites.length === 0
      ? `<tr><td colspan="2" class="empty-state">No pending invites.</td></tr>`
      : opts.invites
          .map(
            (i) =>
              `<tr><td>${escapeHtml(i.email)}</td><td>${escapeHtml(i.invitedBy)}</td></tr>`,
          )
          .join("\n");

  return renderAdminPage({
    title: `${account.name} — All accounts — Shipwright Admin`,
    body: renderSettingsLayout({
      userName: opts.userEmail,
      title: account.name,
      nav: opts.nav ?? buildSettingsNav({ accounts: true }),
      active: ADMIN_ACCOUNTS_PATH,
      toolbarPath: "/admin/settings",
      isAdmin: true,
      body: `<p>${statusBadge(account.status)}</p>
    <p><a href="${ADMIN_ACCOUNTS_PATH}">&larr; All accounts</a></p>
    ${errorHtml}
    <div class="card">
      <div class="card-title">Settings</div>
      <p>Agents: <strong>${account.agentCount} / ${account.maxAgents}</strong></p>
      <form method="POST" action="${base}/update" style="display:grid;gap:8px;max-width:360px;margin-top:12px">
        <label>Name <input name="name" class="form-input" maxlength="100" required value="${escapeHtml(account.name)}" /></label>
        <label>Max agents <input name="maxAgents" type="number" min="0" step="1" class="form-input" required value="${account.maxAgents}" /></label>
        <label>Plan <input name="plan" class="form-input" value="${escapeHtml(account.plan ?? "")}" /></label>
        <label>Trial expires <input name="trialExpiresAt" type="date" class="form-input" value="${escapeHtml(dateOnly(account.trialExpiresAt))}" /></label>
        <div><button type="submit" class="btn btn-primary">Save</button></div>
      </form>
    </div>
    <div class="card">
      <div class="card-title">Agents</div>
      <table class="data-table"><tbody>${agentRows}</tbody></table>
      <form method="POST" action="${base}/agents/assign" style="display:flex;gap:8px;margin-top:12px">
        <input name="agentId" class="form-input" required placeholder="Agent ID" style="max-width:280px" />
        <button type="submit" class="btn btn-primary">Assign agent</button>
      </form>
      <p class="help-text" style="font-size:12px;margin-top:8px">Assigning an agent to this account moves it from its current account, updates its scope immediately and re-applies its tenant pod settings. Historical task-store rows (tasks, PRs) are not moved to the new account.</p>
    </div>
    <div class="card">
      <div class="card-title">Members</div>
      <table class="data-table">
        <thead><tr><th>Email</th><th>Role</th><th></th></tr></thead>
        <tbody>${memberRows}</tbody>
      </table>
      <form method="POST" action="${base}/members/add" style="display:flex;gap:8px;margin-top:12px">
        <input name="email" type="email" class="form-input" required placeholder="user@example.com" style="max-width:280px" />
        <select name="role" class="form-input" style="max-width:120px"><option value="member">member</option><option value="owner">owner</option></select>
        <button type="submit" class="btn btn-primary">Add</button>
      </form>
    </div>
    <div class="card">
      <div class="card-title">Pending invites</div>
      <table class="data-table">
        <thead><tr><th>Email</th><th>Invited by</th></tr></thead>
        <tbody>${inviteRows}</tbody>
      </table>
    </div>
    ${statusAction}`,
    }),
  });
}
