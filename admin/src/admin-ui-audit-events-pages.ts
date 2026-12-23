/**
 * admin/src/admin-ui-audit-events-pages.ts
 * Render function for the Audit events page (platform admins and account owners). Pure
 * string -> string; the route lives in admin-ui-audit-events.ts. Every stored
 * value, including the detail JSON, goes through escapeHtml.
 */

import { renderHelpTip } from "./admin-ui-help-catalogue.ts";
import { renderAdminPage } from "./admin-ui-layout.ts";
import {
  buildSettingsNav,
  renderSettingsLayout,
  type SettingsNav,
} from "./admin-ui-settings-layout.ts";
import { escapeHtml } from "./admin-ui-styles.ts";
import type { AuditEventRecord } from "./audit-events.ts";

export const ADMIN_AUDIT_EVENTS_PATH: string = "/admin/audit-events";

/** Raw (already trimmed) filter values as typed into the form. */
export interface AuditEventsFilterValues {
  agentId?: string;
  accountId?: string;
  actorName?: string;
  action?: string;
  outcome?: string;
  /** Date (YYYY-MM-DD, UTC), inclusive. */
  from?: string;
  /** Date (YYYY-MM-DD, UTC), exclusive. */
  to?: string;
  limit?: string;
}

export interface AuditEventsPageOptions {
  userEmail: string;
  events: AuditEventRecord[];
  filters: AuditEventsFilterValues;
  nextCursor: string | null;
  error?: string;
  /** The URL explicitly asked for all accounts; paging keeps that choice. */
  allAccounts?: boolean;
  /** Settings sidebar nav; defaults to the audit-events-only nav. */
  nav?: SettingsNav;
  /** An account owner's view: pinned to their account, no account filter. */
  ownerView?: boolean;
}

const FILTER_KEYS = [
  "agentId",
  "accountId",
  "actorName",
  "action",
  "outcome",
  "from",
  "to",
  "limit",
] as const;

const OUTCOMES = ["success", "denied", "failed"] as const;

function utcStamp(d: Date): string {
  return new Date(d).toISOString().slice(0, 19).replace("T", " ");
}

function olderHref(
  filters: AuditEventsFilterValues,
  cursor: string,
  allAccounts = false,
  ownerView = false,
): string {
  const params = new URLSearchParams();
  for (const k of FILTER_KEYS) {
    const v = filters[k];
    if (v && !(ownerView && k === "accountId")) params.set(k, v);
  }
  if (!ownerView && allAccounts && !filters.accountId)
    params.set("accountId", "");
  params.set("cursor", cursor);
  return `${ADMIN_AUDIT_EVENTS_PATH}?${params.toString()}`;
}

function textInput(
  name: keyof AuditEventsFilterValues,
  label: string,
  filters: AuditEventsFilterValues,
  type = "text",
): string {
  return `<label>${escapeHtml(label)} <input name="${name}" type="${type}" class="form-input" value="${escapeHtml(filters[name] ?? "")}" /></label>`;
}

function renderFilterForm(
  filters: AuditEventsFilterValues,
  allAccounts = false,
  ownerView = false,
): string {
  const options = ["", ...OUTCOMES]
    .map(
      (o) =>
        `<option value="${o}"${filters.outcome === o ? " selected" : ""}>${o || "Any"}</option>`,
    )
    .join("");
  return `<form method="GET" action="${ADMIN_AUDIT_EVENTS_PATH}" class="card" style="display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;margin-bottom:12px">
    ${textInput("agentId", "Agent ID", filters)}
    ${!ownerView && (filters.accountId || allAccounts) ? `<input type="hidden" name="accountId" value="${escapeHtml(filters.accountId ?? "")}" />` : ""}
    ${textInput("actorName", "Actor", filters)}
    ${textInput("action", "Action", filters)}
    <label>Outcome <select name="outcome" class="form-input">${options}</select></label>
    ${textInput("from", "From (UTC date)", filters, "date")}
    ${textInput("to", "To (UTC date, exclusive)", filters, "date")}
    <button type="submit" class="btn btn-secondary">Filter</button>
  </form>`;
}

function outcomeBadge(outcome: string): string {
  const cls =
    outcome === "success"
      ? "badge-green"
      : outcome === "denied"
        ? "badge-red"
        : "badge-gray";
  return `<span class="badge ${cls}">${escapeHtml(outcome)}</span>`;
}

function field(label: string, value: string | number | null): string {
  return `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value === null ? "—" : String(value))}</div>`;
}

function renderRow(e: AuditEventRecord): string {
  const target = e.targetId ? `${e.targetType} ${e.targetId}` : e.targetType;
  const detail = JSON.stringify(e.detail ?? null, null, 2) ?? "null";
  return `<tr>
    <td>${escapeHtml(utcStamp(e.createdAt))}</td>
    <td>${escapeHtml(e.actorName)}</td>
    <td>${escapeHtml(e.action)}</td>
    <td>${escapeHtml(target)}</td>
    <td>${outcomeBadge(e.outcome)}</td>
    <td>${escapeHtml(e.ip)}</td>
    <td>${escapeHtml(e.requestId)}</td>
  </tr>
  <tr class="audit-detail-row"><td colspan="7"><details><summary>Detail</summary>
    ${field("Event ID", e.id)}
    ${field("Actor kind", e.actorKind)}
    ${field("Actor email", e.actorEmail)}
    ${field("Actor scope", e.actorScope)}
    ${field("Agent ID", e.agentId)}
    ${field("Account ID", e.accountId)}
    ${field("Status code", e.statusCode)}
    ${field("Forwarded for", e.forwardedFor)}
    ${field("User agent", e.userAgent)}
    <pre>${escapeHtml(detail)}</pre>
  </details></td></tr>`;
}

export function renderAuditEventsPage(opts: AuditEventsPageOptions): string {
  const rows =
    opts.events.length === 0
      ? `<tr><td colspan="7" class="empty-state">No audit events.</td></tr>`
      : opts.events.map(renderRow).join("\n");
  const error = opts.error
    ? `<div class="alert alert-error">${escapeHtml(opts.error)}</div>`
    : "";
  const older = opts.nextCursor
    ? `<p><a class="btn btn-secondary" href="${escapeHtml(olderHref(opts.filters, opts.nextCursor, opts.allAccounts, opts.ownerView))}">Older</a></p>`
    : "";

  return renderAdminPage({
    title: "Audit events — Shipwright Admin",
    body: renderSettingsLayout({
      userName: opts.userEmail,
      title: "Audit events",
      nav: opts.nav ?? buildSettingsNav({ auditEvents: true }),
      active: ADMIN_AUDIT_EVENTS_PATH,
      toolbarPath: "/admin/settings",
      ...(opts.ownerView ? { isOwner: true } : { isAdmin: true }),
      body: `${error}${renderFilterForm(opts.filters, opts.allAccounts, opts.ownerView)}<div class="card">
      <table class="data-table">
        <thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Target</th><th>Outcome${renderHelpTip("audit-event-outcome", "Outcome")}</th><th>IP</th><th>Request ID</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>${older}`,
    }),
  });
}
