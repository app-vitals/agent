/**
 * admin/src/admin-ui-github-apps-card.ts
 * Pure renderer for the agent detail page's GitHub Apps block (multi-github-apps
 * 1.9): one section per App with its installations (owner, state, shadowed,
 * last error), an "Add another org" link built from the App's slug, and, when
 * the enterprise installer App is configured, install/uninstall and
 * edit/remove controls that name the App. An agent with one App (or none)
 * keeps today's single "Install on org" block. Every dynamic value is escaped.
 */

import { renderGithubInstallCard } from "./admin-ui-github-identity-pages.ts";
import { escapeHtml } from "./admin-ui-styles.ts";
import type { GithubAppsState } from "./github-apps-state.ts";

/** One App row, as listed by GET /agents/:id/github-apps (no secrets). */
export interface GithubAppCardApp {
  id: string;
  appId: string;
  slug: string | null;
  priority: number;
}

/** One installation row of the latest snapshot. */
export interface GithubAppCardInstallation {
  owner: string;
  state: string;
  appId?: string;
  slug?: string;
  lastError?: string | null;
}

/** The URL where an owner installs the App (never built from user-typed text outside the slug). */
export function githubAppInstallUrl(slug: string): string {
  return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
}

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

function addOrgLink(slug: string | null): string {
  if (!slug || !SLUG_RE.test(slug)) return "";
  return `<a class="github-app-add-org" href="${escapeHtml(githubAppInstallUrl(slug))}" target="_blank" rel="noopener noreferrer">Add another org</a>`;
}

/** The installations belonging to one App; rows with no appId belong to the first App (legacy single app). */
export function installationsForApp(
  app: GithubAppCardApp,
  apps: readonly GithubAppCardApp[],
  installations: readonly GithubAppCardInstallation[],
): GithubAppCardInstallation[] {
  const first = apps[0]?.id === app.id;
  return installations.filter((i) =>
    i.appId !== undefined
      ? i.appId === app.appId
      : i.slug !== undefined && app.slug !== null
        ? i.slug.toLowerCase() === app.slug.toLowerCase()
        : first,
  );
}

function installationRows(rows: readonly GithubAppCardInstallation[]): string {
  if (rows.length === 0) {
    return `<p class="empty-state" data-empty="installations">No installations reported yet.</p>`;
  }
  const body = rows
    .map((i) => {
      const shadowed = i.state === "shadowed";
      const state = shadowed
        ? `<span class="badge badge-gray" data-badge="shadowed" title="A higher-priority App of this agent owns this owner">Shadowed</span>`
        : `<span class="badge ${i.state === "ok" || i.state === "active" ? "badge-green" : "badge-gray"}">${escapeHtml(i.state)}</span>`;
      const err = i.lastError
        ? `<span style="color:#b91c1c">${escapeHtml(i.lastError)}</span>`
        : "&mdash;";
      return `<tr data-owner="${escapeHtml(i.owner)}"><td>${escapeHtml(i.owner)}</td><td>${state}</td><td>${err}</td></tr>`;
    })
    .join("");
  return `<table class="data-table"><thead><tr><th>Owner</th><th>State</th><th>Last error</th></tr></thead><tbody>${body}</tbody></table>`;
}

const ORGS_LOADER_JS = `<script>
        (function() {
          document.querySelectorAll('[data-github-app-orgs]').forEach(function(out) {
            fetch(out.getAttribute('data-url'), { credentials: 'same-origin' })
              .then(function(r) { return r.text(); })
              .then(function(t) { out.innerHTML = t; })
              .catch(function() { out.textContent = 'The request failed.'; });
          });
        })();
      </script>`;

function appControls(agentId: string, app: GithubAppCardApp): string {
  const base = `/admin/agents/${escapeHtml(agentId)}/github-apps/${escapeHtml(encodeURIComponent(app.id))}`;
  const orgs = `/admin/agents/${escapeHtml(agentId)}/github-orgs?appId=${escapeHtml(encodeURIComponent(app.id))}`;
  return `<div style="margin-top:12px">
        <div class="form-label" style="font-weight:600;margin-bottom:6px">Install on org</div>
        <div data-github-app-orgs data-url="${orgs}">Loading...</div>
      </div>
      <details style="margin-top:12px">
        <summary>Edit</summary>
        <form method="POST" action="${base}/update" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px">
          <input name="slug" type="text" class="form-input mono" maxlength="100" placeholder="App slug" value="${escapeHtml(app.slug ?? "")}" />
          <input name="priority" type="number" class="form-input" step="1" title="Lowest wins when two Apps are installed on the same owner" value="${escapeHtml(String(app.priority))}" required />
          <button type="submit" class="btn btn-primary">Save</button>
        </form>
      </details>
      <form method="POST" action="${base}/remove" style="margin-top:8px" onsubmit="return confirm('Remove this GitHub App from the agent?')">
        <button type="submit" class="btn btn-danger" style="font-size:12px;padding:4px 10px">Remove App</button>
      </form>`;
}

/**
 * Add-an-App controls (multi-github-apps 1.10): create a new App from a
 * manifest (private by default) or paste an existing one. Both append the App
 * last in priority; a pasted App is checked against GitHub after saving, and
 * gaps never block the add.
 */
export function renderAddGithubAppForms(agentId: string): string {
  const base = `/admin/agents/${escapeHtml(agentId)}/github-apps`;
  return `<div id="github-apps-add" style="margin-top:16px">
      <details>
        <summary class="btn btn-secondary" style="cursor:pointer">Create new App</summary>
        <form method="POST" action="${base}/new" style="display:flex;flex-direction:column;gap:8px;margin-top:8px">
          <input name="githubOrg" type="text" class="form-input mono" maxlength="39" placeholder="GitHub org that will own the App" required />
          <input name="appName" type="text" class="form-input" maxlength="34" placeholder="App name (optional; must be unique on GitHub)" />
          <label style="font-size:12px"><input type="checkbox" name="public" value="true" /> Public (installable on other orgs; private by default)</label>
          <button type="submit" class="btn btn-primary">Create on GitHub</button>
        </form>
      </details>
      <details style="margin-top:8px">
        <summary class="btn btn-secondary" style="cursor:pointer">Add existing App</summary>
        <form method="POST" action="${base}/add" style="display:flex;flex-direction:column;gap:8px;margin-top:8px">
          <input name="appId" type="text" class="form-input mono" inputmode="numeric" placeholder="App ID" required />
          <input name="slug" type="text" class="form-input mono" maxlength="39" placeholder="App slug" />
          <input name="installationId" type="text" class="form-input mono" inputmode="numeric" placeholder="Installation ID (optional)" />
          <textarea name="privateKey" class="form-input mono" rows="4" placeholder="-----BEGIN RSA PRIVATE KEY-----" required autocomplete="off"></textarea>
          <button type="submit" class="btn btn-primary">Validate and add</button>
        </form>
      </details>
    </div>`;
}

/**
 * The GitHub Apps block. One App or none: today's "Install on org" block (plus
 * the add-org link when the slug is known). Several Apps: one section each.
 * Controls (install/uninstall, edit, remove) only render for appsState "both";
 * otherwise a section is read-only with just the link.
 */
export function renderGithubAppsCard(
  agentId: string,
  apps: readonly GithubAppCardApp[],
  installations: readonly GithubAppCardInstallation[],
  appsState: GithubAppsState = "both",
): string {
  if (apps.length <= 1) {
    const link = addOrgLink(apps[0]?.slug ?? null);
    return `${renderGithubInstallCard(agentId, appsState)}${link ? `<div style="margin-top:8px">${link}</div>` : ""}${renderAddGithubAppForms(agentId)}`;
  }
  const controls = appsState === "both";
  const sections = apps
    .map((app) => {
      const label = app.slug ?? app.appId;
      const link = addOrgLink(app.slug);
      return `<div class="github-app-section" data-app-id="${escapeHtml(app.appId)}" style="border:1px solid var(--vos-border, #ddd);border-radius:6px;padding:12px;margin-top:12px">
      <div style="font-weight:600;margin-bottom:8px">${escapeHtml(label)} <span class="mono" style="color:var(--vos-text-muted);font-size:12px;font-weight:400">App ${escapeHtml(app.appId)} &middot; priority ${escapeHtml(String(app.priority))}</span></div>
      ${installationRows(installationsForApp(app, apps, installations))}
      ${link ? `<div style="margin-top:8px">${link}</div>` : ""}
      ${controls ? appControls(agentId, app) : ""}
    </div>`;
    })
    .join("");
  return `<div id="github-apps-card" style="margin-top:20px">
      <div class="form-label" style="font-weight:600">GitHub Apps</div>
      ${controls ? "" : `<p style="color:var(--vos-text-muted);font-size:12px;margin:4px 0 0">Installing, editing and removing Apps needs the enterprise installer App.</p>`}
      ${sections}
      ${renderAddGithubAppForms(agentId)}
      ${controls ? ORGS_LOADER_JS : ""}
    </div>`;
}
