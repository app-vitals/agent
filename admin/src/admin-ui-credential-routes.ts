/**
 * admin/src/admin-ui-credential-routes.ts
 * Agent detail page, Configuration section: the Credential routes card. It
 * lists the agent's routes (generated platform routes and custom ones) with
 * kind, upstream, credential source and whether a credential is available.
 * It never renders a credential value: only the source name and a yes/no.
 *
 * The listing is the end state. The platform group switch rendered under it
 * (`renderCredentialRouteGroupControl`) is TEMPORARY migration tooling and is
 * removed with the rollout (task 11.2): delete that function, its call below,
 * the `groups` field and the POST route in admin-ui.ts.
 */

import { escapeHtml } from "./admin-ui-styles.ts";
import type {
  AgentCredentialRouteView,
  CredentialRouteKind,
} from "./agent-credential-routes.ts";
import { PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX } from "./default-credential-routes.ts";

/** One route as the card renders it. Carries no credential value. */
export interface CredentialRouteItem {
  name: string;
  kind: CredentialRouteKind;
  upstream: string;
  /** `agent-env:KEY`, `github-app` or `literal`. */
  credentialSource: string;
  /** Generated from code (a platform group) rather than stored. */
  generated: boolean;
  /** A credential is available now (never its value). */
  available: boolean;
}

/** What the page knows about an agent, to judge credential availability. */
export interface CredentialAvailabilityInput {
  /** Names of the agent's env keys (values are never passed in). */
  envKeys: ReadonlySet<string>;
  /** The agent has a GitHub App. */
  hasGithubApp: boolean;
}

/** TEMPORARY (task 11.2): a platform group and whether it is on. */
export interface CredentialRouteGroupItem {
  name: string;
  enabled: boolean;
}

export interface CredentialRoutesCardOptions {
  /** TEMPORARY (task 11.2): groups with the switch; absent hides the switch. */
  groups?: readonly CredentialRouteGroupItem[];
}

export function toCredentialRouteItem(
  view: AgentCredentialRouteView,
  input: CredentialAvailabilityInput,
): CredentialRouteItem {
  const source = view.credentialSource;
  let available: boolean;
  // The broker holds a token for an App agent and for a PAT agent alike.
  if (source === "github-app")
    available = input.hasGithubApp || input.envKeys.has("GH_TOKEN");
  else if (source.startsWith("agent-env:"))
    available = input.envKeys.has(source.slice("agent-env:".length));
  else available = view.hasLiteral;
  return {
    name: view.name,
    kind: view.kind,
    upstream: view.upstream,
    credentialSource: source,
    generated: view.id.startsWith(PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX),
    available,
  };
}

function renderRow(r: CredentialRouteItem): string {
  return `<tr>
              <td>${escapeHtml(r.name)}</td>
              <td>${escapeHtml(r.kind)}</td>
              <td>${escapeHtml(r.upstream)}</td>
              <td>${escapeHtml(r.credentialSource)}</td>
              <td>${r.generated ? "generated" : "custom"}</td>
              <td data-credential="${r.available ? "available" : "missing"}">${r.available ? "available" : "missing"}</td>
            </tr>`;
}

export function renderCredentialRoutesCard(
  agentId: string,
  routes: readonly CredentialRouteItem[],
  opts?: CredentialRoutesCardOptions,
): string {
  const rows =
    routes.map(renderRow).join("\n") ||
    `<tr><td colspan="6" class="empty-state">No credential routes.</td></tr>`;
  return `<div class="card" id="credential-routes-card">
      <div class="card-title">Credential routes</div>
      <div class="data-table-wrapper">
        <table class="data-table" id="credential-routes-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Kind</th>
              <th>Upstream</th>
              <th>Source</th>
              <th>Origin</th>
              <th>Credential</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>
      ${opts?.groups ? renderCredentialRouteGroupControl(agentId, opts.groups) : ""}
    </div>`;
}

/**
 * TEMPORARY (task 11.2): the on/off control for each platform route group.
 * Posts to POST /admin/agents/:id/credential-route-groups/:group, which only
 * an admin may use. Remove with the rollout; the listing above stays.
 */
export function renderCredentialRouteGroupControl(
  agentId: string,
  groups: readonly CredentialRouteGroupItem[],
): string {
  if (groups.length === 0) return "";
  const forms = groups
    .map(
      (
        g,
      ) => `<form method="POST" action="/admin/agents/${encodeURIComponent(agentId)}/credential-route-groups/${encodeURIComponent(g.name)}" style="display:inline-block;margin-right:12px">
          <span>Platform group <strong>${escapeHtml(g.name)}</strong>: ${g.enabled ? "on" : "off"}</span>
          <input type="hidden" name="enabled" value="${g.enabled ? "false" : "true"}">
          <button type="submit" class="btn btn-secondary" style="font-size:11px;padding:3px 8px">${g.enabled ? "Switch off" : "Switch on"}</button>
        </form>`,
    )
    .join("\n        ");
  return `<div id="credential-route-groups" style="margin-top:12px">
        <div class="field-hint">TEMPORARY migration control: switching a group on generates its routes for this agent; switching it off restores direct access.</div>
        ${forms}
      </div>`;
}
