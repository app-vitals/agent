/**
 * admin/src/admin-ui-github-identity-pages.ts
 * Pure renderers for the agent detail page's GitHub identity row and access
 * preview (GHE-2.5). Both are platform-admin only and shown only when the
 * enterprise GitHub apps are configured; the caller decides that. Every
 * dynamic value is escaped. The input is the GHE-2.4 preview, which carries
 * repo names and levels only (no token or key ever reaches this module).
 */

import {
  type GithubAppsState,
  LOOKUP_MISSING_REASON,
  LOOKUP_ONLY_REASON,
} from "./github-apps-state.ts";
import type { GheOrgs } from "./admin-ui-github-enterprise-pages.ts";
import { escapeHtml } from "./admin-ui-styles.ts";

export interface GithubAccessRepo {
  fullName: string;
  level: string;
  canPush: boolean;
}

export type GithubAccessOrgStatus =
  | "ok"
  | "lookup_app_not_installed"
  | "rate_limited"
  | "partial"
  | "error";

export interface GithubAccessOrg {
  org: string;
  status: GithubAccessOrgStatus;
  repos: GithubAccessRepo[];
  unresolved: number;
  /** Optional cause shown in the partial-results banner. */
  reason?: string;
}

/** JSON body of GET /agents/:id/github-access. */
export interface GithubAccessPreviewView {
  status: "ok" | "user_not_found" | "unconfigured";
  access?: {
    username: string;
    outcome: "ok" | "user_not_found";
    userVerified: boolean;
    orgs: GithubAccessOrg[];
    unresolved: number;
    complete: boolean;
    checkedAt: string;
  };
}

const STATUS_BADGES: Record<GithubAccessOrgStatus, [string, string]> = {
  ok: ["badge-green", "ok"],
  lookup_app_not_installed: ["badge-gray", "lookup app not installed"],
  rate_limited: ["badge-warning", "rate-limited"],
  partial: ["badge-warning", "partial"],
  error: ["badge-warning", "error"],
};

function statusBadge(status: string): string {
  const [cls, label] = STATUS_BADGES[status as GithubAccessOrgStatus] ?? [
    "badge-warning",
    status,
  ];
  return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
}

/** The GitHub username `<tr>` for the "Owner & identities" card. */
export function renderGithubUsernameRow(
  agentId: string,
  username: string | null | undefined,
): string {
  const action = `/admin/agents/${escapeHtml(agentId)}/github-username`;
  const clear = username
    ? `<form method="POST" action="${action}" style="display:inline">
          <input type="hidden" name="githubUsername" value="" />
          <button type="submit" class="btn btn-danger" id="clear-github-username">Clear</button>
        </form>`
    : "";
  return `<tr><td style="color:var(--vos-text-muted);width:200px">GitHub username</td><td>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <form method="POST" action="${action}" id="github-username-form" style="display:flex;gap:8px;align-items:center">
            <input name="githubUsername" type="text" class="form-input mono" maxlength="39" placeholder="GitHub login" value="${escapeHtml(username ?? "")}" required />
            <button type="submit" class="btn btn-primary">Save</button>
          </form>
          ${clear}
        </div>
      </td></tr>`;
}

/** The "Preview access" fragment (rendered inside the GitHub card); the button loads the fragment from the UI route. */
export function renderGithubAccessCard(agentId: string): string {
  const url = `/admin/agents/${escapeHtml(agentId)}/github-access`;
  return `<div id="github-access-card" style="margin-top:20px">
      <div class="form-label" style="font-weight:600;margin-bottom:6px">Preview access</div>
      <p style="color:var(--vos-text-muted);font-size:12px;margin:0 0 12px">Shows the repos this agent's GitHub user can reach. Read-only; nothing is stored.</p>
      <button type="button" class="btn btn-primary" id="github-access-btn" data-url="${url}">Preview access</button>
      <div id="github-access-result" style="margin-top:12px"></div>
      <script>
        (function() {
          var btn = document.getElementById('github-access-btn');
          var out = document.getElementById('github-access-result');
          if (!btn || !out) return;
          btn.addEventListener('click', function() {
            btn.disabled = true;
            out.textContent = 'Loading...';
            fetch(btn.getAttribute('data-url'), { credentials: 'same-origin' })
              .then(function(r) { return r.text(); })
              .then(function(t) { out.innerHTML = t; })
              .catch(function() { out.textContent = 'The request failed.'; })
              .then(function() { btn.disabled = false; });
          });
        })();
      </script>
    </div>`;
}

/** Fragment rendered into the preview card; also the body of the UI route. */
export function renderGithubAccessResult(
  preview: GithubAccessPreviewView,
): string {
  if (preview.status === "unconfigured") {
    return `<div class="alert alert-warning" data-reason="lookup-missing">${escapeHtml(LOOKUP_MISSING_REASON)}</div>`;
  }
  const access = preview.access;
  if (
    preview.status === "user_not_found" ||
    access?.outcome === "user_not_found"
  ) {
    const who = access?.username ? ` "${escapeHtml(access.username)}"` : "";
    return `<div class="alert alert-warning">GitHub user${who} was not found.</div>`;
  }
  if (!access) return renderGithubAccessError("No preview was returned.");

  const orgs = access.orgs;
  const reasons = orgs
    .filter((o) => o.reason)
    .map((o) => `${escapeHtml(o.org)}: ${escapeHtml(o.reason ?? "")}`)
    .join("; ");
  const warn =
    !access.complete || orgs.some((o) => o.status !== "ok")
      ? `<div class="alert alert-warning">Partial results: some organizations or repos could not be checked${access.unresolved > 0 ? ` (${access.unresolved} unresolved)` : ""}. Repos that are not listed are unknown, not necessarily inaccessible.${reasons ? ` ${reasons}.` : ""}</div>`
      : "";
  if (orgs.length === 0) {
    return `${warn}<p class="empty-state">No organizations to check.</p>`;
  }
  const groups = orgs
    .map((o) => {
      const rows =
        o.repos.length === 0
          ? `<tr><td colspan="3" class="empty-state">No repos.</td></tr>`
          : o.repos
              .map(
                (r) =>
                  `<tr><td class="mono">${escapeHtml(r.fullName)}</td><td>${escapeHtml(r.level)}</td><td>${r.canPush ? '<span class="badge badge-green" title="Can push">push</span>' : ""}</td></tr>`,
              )
              .join("");
      const unresolved =
        o.unresolved > 0
          ? ` <span style="color:var(--vos-text-muted);font-size:12px">${o.unresolved} unresolved</span>`
          : "";
      return `<div class="github-access-org" style="margin-bottom:16px">
        <div style="font-weight:600;margin-bottom:6px">${escapeHtml(o.org)} ${statusBadge(o.status)}${unresolved}</div>
        <table class="detail-table"><thead><tr><th>Repo</th><th>Level</th><th>Push</th></tr></thead><tbody>${rows}</tbody></table>
      </div>`;
    })
    .join("");
  return `${warn}${groups}`;
}

export function renderGithubAccessError(message: string): string {
  return `<div class="alert alert-error">${escapeHtml(message)}</div>`;
}

/**
 * "Install on org" block (GHC-1.2); lazy-loads the org list fragment on page
 * load. In lookup-only it explains that installing needs an installer App
 * instead of loading the (installer-backed) org list.
 */
export function renderGithubInstallCard(
  agentId: string,
  appsState: GithubAppsState = "both",
): string {
  if (appsState === "lookup_only") {
    return `<div id="github-install-card" style="margin-top:20px">
      <div class="form-label" style="font-weight:600;margin-bottom:6px">Install on org</div>
      <div class="alert alert-warning" data-reason="lookup-only">${escapeHtml(LOOKUP_ONLY_REASON)}</div>
    </div>`;
  }
  const url = `/admin/agents/${escapeHtml(agentId)}/github-orgs`;
  return `<div id="github-install-card" style="margin-top:20px">
      <div class="form-label" style="font-weight:600;margin-bottom:6px">Install on org</div>
      <p style="color:var(--vos-text-muted);font-size:12px;margin:0 0 12px">Installs this agent's GitHub App on an organization.</p>
      <div id="github-install-result" data-url="${url}">Loading...</div>
      <script>
        (function() {
          var out = document.getElementById('github-install-result');
          if (!out) return;
          fetch(out.getAttribute('data-url'), { credentials: 'same-origin' })
            .then(function(r) { return r.text(); })
            .then(function(t) { out.innerHTML = t; })
            .catch(function() { out.textContent = 'The request failed.'; });
        })();
      </script>
    </div>`;
}

function installedBadge(v: boolean | null): string {
  if (v === null) return "&mdash;";
  return v
    ? `<span class="badge badge-green">Installed</span>`
    : `<span class="badge badge-gray">Not installed</span>`;
}

/** Most repositories one install can select (mirrors the API and GitHub). */
export const MAX_INSTALL_REPOSITORIES = 50;

// Recomputes the Selected checklist state on any change: shows the list and
// count only for Selected, and blocks submit for 0 or more than the cap.
const INSTALL_FORM_JS = `var f=this,s=f.querySelector('input[name=repositorySelection]:checked').value==='selected',n=f.querySelectorAll('input[name=repositories]:checked').length,b=f.querySelector('button[type=submit]'),c=f.querySelector('[data-count]'),bad=s&&(n<1||n>${MAX_INSTALL_REPOSITORIES});f.querySelector('[data-selected-panel]').style.display=s?'block':'none';c.textContent=n+' of ${MAX_INSTALL_REPOSITORIES} selected';c.style.color=bad?'#b91c1c':'';b.disabled=bad||b.hasAttribute('data-locked')`;

/** The Install form for one not-installed org: All or Selected (capped checklist). */
function installForm(
  base: string,
  repos: readonly string[],
  disabled: string,
): string {
  const known = repos.length > 0;
  const initial = repos.slice(0, MAX_INSTALL_REPOSITORIES);
  const items = repos
    .map((r, i) => {
      const checked = i < MAX_INSTALL_REPOSITORIES ? " checked" : "";
      return `<label style="display:block;font-size:12px"><input type="checkbox" name="repositories" value="${escapeHtml(r)}"${checked}> ${escapeHtml(r)}</label>`;
    })
    .join("");
  const panel = known
    ? `<div style="max-height:160px;overflow:auto;border:1px solid #ddd;padding:4px 8px;margin:4px 0">${items}</div>`
    : `<p style="font-size:12px;margin:4px 0">No cached repositories for this organization yet. Refresh the GitHub cache to choose repositories, or install on All.</p>`;
  const locked = disabled ? " data-locked" : "";
  return `<form method="POST" action="${base}/install" style="display:inline-block;margin:0;text-align:left" onchange="${escapeHtml(INSTALL_FORM_JS)}"><label style="font-size:12px"><input type="radio" name="repositorySelection" value="all"${known ? "" : " checked"}> All repositories</label> <label style="font-size:12px"><input type="radio" name="repositorySelection" value="selected"${known ? " checked" : ""}> Selected (max ${MAX_INSTALL_REPOSITORIES})</label><div data-selected-panel style="display:${known ? "block" : "none"}">${panel}<span data-count style="font-size:12px">${initial.length} of ${MAX_INSTALL_REPOSITORIES} selected</span></div><button type="submit" class="btn btn-primary" style="font-size:12px;padding:4px 10px"${locked}${disabled}>Install</button></form>`;
}

/** Fragment for the Install on org block: org list with app status and Install buttons. */
export function renderGithubOrgsFragment(
  agentId: string,
  data: GheOrgs,
  /** Cached pushable repo names per org (never a live GitHub read). Absent/empty = no pre-fill. */
  repoChoices: Record<string, readonly string[]> = {},
): string {
  if (!data.configured) {
    return `<div class="alert alert-warning" data-reason="installer-unconfigured">The installer GitHub App is not configured. Installing the agent App on an organization needs an enterprise installer App (GitHub Enterprise Cloud).</div>`;
  }
  const reason = data.agentAppReason
    ? `<div class="alert alert-error">${escapeHtml(data.agentAppReason)}</div>`
    : "";
  if (data.orgs.length === 0) {
    return `${reason}<p class="empty-state">No installable organizations.</p>`;
  }
  const disabled = data.agentAppReason ? " disabled" : "";
  const rows = data.orgs
    .map((o) => {
      const base = `/admin/agents/${escapeHtml(agentId)}/github-orgs/${escapeHtml(encodeURIComponent(o.login))}`;
      const action = o.agentAppInstalled
        ? `<button type="button" class="btn btn-danger" style="font-size:12px;padding:4px 10px" data-url="${base}/uninstall-confirm" onclick="var b=this,t=document.getElementById('uninstall-confirm-'+b.getAttribute('data-org'));b.disabled=true;fetch(b.getAttribute('data-url'),{credentials:'same-origin'}).then(function(r){return r.text()}).then(function(h){t.innerHTML=h}).catch(function(){t.textContent='The request failed.'}).then(function(){b.disabled=false})" data-org="${escapeHtml(o.login)}"${disabled}>Uninstall</button>`
        : installForm(base, repoChoices[o.login] ?? [], disabled);
      const confirmRow = o.agentAppInstalled
        ? `<tr><td colspan="4" id="uninstall-confirm-${escapeHtml(o.login)}" style="padding:0"></td></tr>`
        : "";
      return `<tr><td>${escapeHtml(o.login)}</td><td>${installedBadge(o.lookupAppInstalled)}</td><td>${installedBadge(o.agentAppInstalled)}</td><td style="text-align:right">${action}</td></tr>${confirmRow}`;
    })
    .join("");
  return `${reason}<table class="data-table">
        <thead><tr><th>Organization</th><th>Lookup app</th><th>Agent app</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
}

export interface GithubUninstallPreviewView {
  org: string;
  repos: string[];
  openWork: { id: string; repo: string; title?: string }[];
  warnings?: string[];
}

/** The confirm step for uninstalling the agent App from an org (GIS-1.6). */
export function renderGithubUninstallConfirm(
  agentId: string,
  view: GithubUninstallPreviewView,
): string {
  const org = escapeHtml(view.org);
  const action = `/admin/agents/${escapeHtml(agentId)}/github-orgs/${escapeHtml(encodeURIComponent(view.org))}/uninstall`;
  const repos =
    view.repos.length === 0
      ? `<p class="empty-state">No agent repos would be removed.</p>`
      : `<ul>${view.repos.map((r) => `<li class="mono">${escapeHtml(r)}</li>`).join("")}</ul>`;
  const work =
    view.openWork.length === 0
      ? `<p class="empty-state">No open tasks or PRs would be blocked.</p>`
      : `<ul>${view.openWork.map((w) => `<li><span class="mono">${escapeHtml(w.id)}</span> (${escapeHtml(w.repo)})${w.title ? ` ${escapeHtml(w.title)}` : ""}</li>`).join("")}</ul>`;
  const warnings = (view.warnings ?? [])
    .map((w) => `<div class="alert alert-warning">${escapeHtml(w)}</div>`)
    .join("");
  const confirmAll =
    view.repos.length > 10
      ? `<input type="hidden" name="confirmRemovals" value="true" />`
      : "";
  return `<div class="alert alert-warning" data-reason="uninstall-confirm" style="margin:8px 0">
      <div style="font-weight:600">Uninstall the agent App from ${org}?</div>
      ${warnings}
      <div style="margin-top:8px">Agent repos to be removed:</div>${repos}
      <div>Open tasks and PRs to be blocked:</div>${work}
      <form method="POST" action="${action}" style="margin:8px 0 0">${confirmAll}<button type="submit" class="btn btn-danger">Confirm uninstall</button></form>
    </div>`;
}
