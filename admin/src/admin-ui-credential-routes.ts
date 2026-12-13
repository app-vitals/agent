/**
 * admin/src/admin-ui-credential-routes.ts
 * Agent detail page, Configuration section: the Credential routes card. It
 * lists the agent's routes (generated platform routes and custom ones) with
 * kind, upstream, credential source and whether a credential is available.
 * It never renders a credential value: only the source name and a yes/no.
 *
 * A read-only status view: platform groups are always on, so there is no
 * switch.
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
  routes: readonly CredentialRouteItem[],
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
    </div>`;
}
