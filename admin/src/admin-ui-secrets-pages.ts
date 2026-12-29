/**
 * admin/src/admin-ui-secrets-pages.ts
 * Render functions for Settings > Secrets (account secrets). Pure string ->
 * string; routes live in admin-ui-secrets.ts.
 *
 * Values are write-only: nothing here takes a value as input, so no page can
 * echo one, including after a rejected submission.
 */

import { renderAdminPage } from "./admin-ui-layout.ts";
import {
  buildSettingsNav,
  renderSettingsLayout,
  SETTINGS_SECRETS_PATH,
  type SettingsNav,
} from "./admin-ui-settings-layout.ts";
import { escapeHtml } from "./admin-ui-styles.ts";
import type {
  AccountSecretUsage,
  AccountSecretView,
  SecretTemplateUse,
} from "./secret-store.ts";

const BASE = SETTINGS_SECRETS_PATH;

export interface SecretsPageBaseOptions {
  userEmail: string;
  isAdmin?: boolean;
  nav?: SettingsNav;
  /** The account being managed (picked in the navbar). */
  accountId: string;
  accountName?: string;
  /** IANA zone the change dates are shown in. */
  timezone: string;
  /** Display name of a template's agent type. */
  specialtyLabel: (specialty: string) => string;
  error?: string;
  notice?: string;
}

export interface SecretsPageOptions extends SecretsPageBaseOptions {
  secrets: AccountSecretView[];
}

export interface SecretDeletePageOptions extends SecretsPageBaseOptions {
  secret: AccountSecretView;
}

/**
 * Identifies what a secret is used by: "" when unused. The delete
 * confirmation posts it back, so a confirmation only covers the agents and
 * templates that were listed.
 */
export function secretUsageStamp(usage: AccountSecretUsage): string {
  return [
    ...usage.agents.map((a) => `agent:${a.agentId}`),
    ...usage.templates.map(
      (t) =>
        `template:${t.templateId}(${t.agents
          .map((a) => a.agentId)
          .sort()
          .join(" ")})`,
    ),
  ]
    .sort()
    .join(",");
}

const templateLabel = (
  o: SecretsPageBaseOptions,
  t: SecretTemplateUse,
): string =>
  t.specialty === null ? "All agent types" : o.specialtyLabel(t.specialty);

/** The templates (with their followers) and agents using a secret. */
function usageList(
  o: SecretsPageBaseOptions,
  usage: AccountSecretUsage,
): string {
  const templates = usage.templates.map((t) => {
    const followers =
      t.agents.length === 0
        ? "no agents follow it yet"
        : `followed by ${t.agents.map((a) => escapeHtml(a.agentName)).join(", ")}`;
    return `<li>Template <strong>${escapeHtml(templateLabel(o, t))}</strong>: ${followers}</li>`;
  });
  const agents = usage.agents.map(
    (a) => `<li>Agent <strong>${escapeHtml(a.agentName)}</strong></li>`,
  );
  return `<ul style="margin:0;padding-left:18px">${[...templates, ...agents].join("")}</ul>`;
}

const hiddenAccount = (o: SecretsPageBaseOptions) =>
  `<input type="hidden" name="accountId" value="${escapeHtml(o.accountId)}" />`;

const secretPath = (s: AccountSecretView, action: "replace" | "delete") =>
  `${BASE}/${encodeURIComponent(s.id)}/${action}`;

const listHref = (o: SecretsPageBaseOptions) =>
  `${BASE}?accountId=${encodeURIComponent(o.accountId)}`;

/** A write-only value field: never prefilled. */
const valueInput = (attrs: string) =>
  `<input type="password" name="value" class="form-input" autocomplete="off" required ${attrs} />`;

function layout(o: SecretsPageBaseOptions, body: string): string {
  const flash = `${o.error ? `<div class="alert alert-error" role="alert">${escapeHtml(o.error)}</div>` : ""}${o.notice ? `<div class="alert alert-success" role="status">${escapeHtml(o.notice)}</div>` : ""}`;
  return renderAdminPage({
    title: "Secrets — Settings — Shipwright Admin",
    body: renderSettingsLayout({
      userName: o.userEmail,
      title: "Secrets",
      nav: o.nav ?? buildSettingsNav({ secrets: true }),
      active: BASE,
      isAdmin: o.isAdmin ?? false,
      // Only admins and account owners ever reach these pages.
      isOwner: true,
      body: `${flash}<p class="help-text">Account <strong>${escapeHtml(o.accountName ?? o.accountId)}</strong></p>${body}`,
    }),
  });
}

function secretRow(o: SecretsPageOptions, s: AccountSecretView): string {
  const name = escapeHtml(s.name);
  const used = secretUsageStamp(s.usage) !== "";
  return `<tr data-secret-id="${escapeHtml(s.id)}">
        <td class="mono">${name}</td>
        <td>${used ? usageList(o, s.usage) : `<span class="help-text">Not used</span>`}</td>
        <td>${escapeHtml(s.updatedAt.toLocaleDateString("en-US", { timeZone: o.timezone }))}</td>
        <td>
          <form method="POST" action="${escapeHtml(secretPath(s, "replace"))}" style="display:inline">${hiddenAccount(o)}${valueInput(`placeholder="New value" aria-label="New value for ${name}"`)} <button type="submit" class="btn btn-secondary">Replace</button></form>
          <a class="btn btn-secondary" href="${escapeHtml(`${secretPath(s, "delete")}?accountId=${encodeURIComponent(o.accountId)}`)}">Delete</a>
        </td>
      </tr>`;
}

export function renderSecretsPage(o: SecretsPageOptions): string {
  const table =
    o.secrets.length === 0
      ? `<p class="help-text">No secrets yet.</p>`
      : `<div class="data-table-wrapper"><table class="data-table"><thead><tr><th>Name</th><th>Used by</th><th>Changed</th><th></th></tr></thead><tbody>${o.secrets.map((s) => secretRow(o, s)).join("")}</tbody></table></div>`;
  return layout(
    o,
    `<div class="card"><div class="card-title">Secrets</div>
      <p class="help-text">Values are stored encrypted and never shown again. A new secret reaches no agent until a template or an agent uses it. These fields take single-line values: line breaks are removed.</p>
      ${table}</div>
    <div class="card"><div class="card-title">Add a secret</div>
      <form method="POST" action="${BASE}">
        ${hiddenAccount(o)}
        <div class="form-group"><label class="form-label" for="secret-name">Name</label><input id="secret-name" name="name" class="form-input" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="WIDGET_TOKEN" required />
          <p class="help-text">An environment variable name: A-Z, 0-9 and _. It cannot be changed later.</p></div>
        <div class="form-group"><label class="form-label" for="secret-value">Value</label>${valueInput(`id="secret-value"`)}</div>
        <button type="submit" class="btn btn-primary">Add secret</button>
      </form></div>`,
  );
}

/** The delete confirmation step: what will break, then an explicit submit. */
export function renderSecretDeletePage(o: SecretDeletePageOptions): string {
  const s = o.secret;
  const stamp = secretUsageStamp(s.usage);
  const impact =
    stamp === ""
      ? `<p>Nothing uses it.</p>`
      : `<div class="alert alert-warning">These use the secret and will break when it is deleted:</div>${usageList(o, s.usage)}`;
  return layout(
    o,
    `<div class="card"><div class="card-title">Delete ${escapeHtml(s.name)}?</div>
      ${impact}
      <p class="help-text">Deleting cannot be undone.</p>
      <form method="POST" action="${escapeHtml(secretPath(s, "delete"))}">
        ${hiddenAccount(o)}<input type="hidden" name="confirm" value="${escapeHtml(stamp)}" />
        <button type="submit" class="btn btn-primary">${stamp === "" ? "Delete secret" : "Delete anyway"}</button>
        <a class="btn btn-secondary" href="${escapeHtml(listHref(o))}">Cancel</a>
      </form></div>`,
  );
}
