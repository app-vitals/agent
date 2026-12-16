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

import { credentialSourceTokenVar } from "@app-vitals/agent-lib/credential-source";
import { escapeHtml } from "./admin-ui-styles.ts";
import {
  AGENT_ENV_DEPRECATION_WARNING,
  type AgentCredentialRouteView,
  type CredentialRouteKind,
} from "./agent-credential-routes.ts";
import { PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX } from "./default-credential-routes.ts";

/** One route as the card renders it. Carries no credential value. */
export interface CredentialRouteItem {
  name: string;
  kind: CredentialRouteKind;
  upstream: string;
  /** `agent-env:KEY`, `platform:NAME`, `github-app` or `literal`. */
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
  else if (source === "literal") available = view.hasLiteral;
  else {
    // `agent-env:KEY` or `platform:NAME`: the env var that holds the token.
    const tokenVar = credentialSourceTokenVar(source);
    available = tokenVar !== null && input.envKeys.has(tokenVar);
  }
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

const TABLE_HEAD = `<thead>
            <tr>
              <th>Name</th>
              <th>Kind</th>
              <th>Upstream</th>
              <th>Source</th>
              <th>Origin</th>
              <th>Credential</th>
            </tr>
          </thead>`;

const NO_CUSTOM_ROUTES =
  "No custom credential routes. Platform routes (task store, admin, chat, git) are managed for you.";

/**
 * Custom routes are shown to everyone. Generated platform routes are shown
 * only to platform admins, inside a collapsed section. Rendering only: the
 * route data and list API are unchanged.
 */
export function renderCredentialRoutesCard(
  routes: readonly CredentialRouteItem[],
  isAdmin: boolean,
): string {
  const custom = routes.filter((r) => !r.generated);
  const generated = routes.filter((r) => r.generated);
  const rows =
    custom.map(renderRow).join("\n") ||
    `<tr><td colspan="6" class="empty-state">${NO_CUSTOM_ROUTES}</td></tr>`;
  const platformSection =
    isAdmin && generated.length > 0
      ? `
      <details id="credential-routes-platform">
        <summary>Platform-managed routes</summary>
        <div class="data-table-wrapper">
          <table class="data-table" id="credential-routes-platform-table">
            ${TABLE_HEAD}
            <tbody>
              ${generated.map(renderRow).join("\n")}
            </tbody>
          </table>
        </div>
      </details>`
      : "";
  const deprecation = (isAdmin ? [...custom, ...generated] : custom).some((r) =>
    r.credentialSource.startsWith("agent-env:"),
  )
    ? `
      <p class="empty-state" id="credential-routes-agent-env-deprecation">${AGENT_ENV_DEPRECATION_WARNING}</p>`
    : "";
  return `<div class="card" id="credential-routes-card">
      <div class="card-title">Credential routes</div>${deprecation}
      <div class="data-table-wrapper">
        <table class="data-table" id="credential-routes-table">
          ${TABLE_HEAD}
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>${platformSection}
    </div>`;
}
