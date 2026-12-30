// The env editor's per-row notes and its "Set by connections" list. The names
// come from the lists the runtime's child env filter uses (lib/child-env.ts),
// so both follow the filter.

import {
  BROKER_PLACEHOLDER_ENV_VARS,
  BROKER_PLACEHOLDER_TOKEN,
  MAPPED_ENV_VARS,
  npmRouteEnvVars,
  RUNTIME_ONLY_ENV_VARS,
  RUNTIME_SCOPED_ENV_VARS,
  routeEnvVarNameProblem,
} from "@app-vitals/agent-lib/child-env";
import { escapeHtml } from "@app-vitals/agent-lib/web/toolbar.ts";

/** The filter replaces a set value with the platform's own token. */
const AGENT_KEY = "SHIPWRIGHT_AGENT_API_KEY";

/**
 * Names whose value, when set on an agent with these env vars, the agent cannot
 * read. The provider credentials in the list depend on the agent's runtime.
 */
export function unreadableEnvNames(
  envVars: Readonly<Record<string, string>>,
): string[] {
  // Same reading of the selector as buildChildEnv: unset or unknown is Claude.
  const other =
    envVars.SHIPWRIGHT_AGENT_RUNTIME?.trim().toLowerCase() === "codex"
      ? "claude"
      : "codex";
  return [
    ...RUNTIME_ONLY_ENV_VARS,
    ...MAPPED_ENV_VARS,
    AGENT_KEY,
    ...RUNTIME_SCOPED_ENV_VARS[other],
  ];
}

/**
 * The note on a variable's row, empty when the agent receives its value.
 * `withheld` holds every name the agent is never given.
 */
export function renderEnvRowNote(
  name: string,
  withheld: ReadonlySet<string>,
): string {
  let note: string;
  if (withheld.has(name)) {
    note = "Not passed to the agent.";
  } else if (BROKER_PLACEHOLDER_ENV_VARS.includes(name)) {
    note =
      "While the credential broker serves it, the agent gets a placeholder, not this value.";
  } else {
    return "";
  }
  return `<div data-env-note="${escapeHtml(name)}" style="font-family:var(--vos-font-sans, sans-serif);font-size:12px;color:var(--vos-text-muted)">${note}</div>`;
}

/** A credential route, as far as the variables it sets go. */
export interface ConnectionEnvRoute {
  name: string;
  kind: string;
  credentialSource: string;
  enabled?: boolean;
  urlEnvVar?: string;
  tokenEnvVar?: string;
  /** npm routes only. */
  upstream?: string;
  scopes?: readonly string[];
}

export interface ConnectionEnvInput {
  routes: readonly ConnectionEnvRoute[];
  /** Names the operator supplies: variables and exposed secrets. */
  suppliedNames: ReadonlySet<string>;
  hasGithubApp: boolean;
  /** A personal access token is stored for the agent. */
  hasGithubPat: boolean;
}

/** One variable a connection sets. It never carries a real value. */
export interface ConnectionEnvVar {
  name: string;
  placeholder: string;
  source: string;
}

/**
 * The variables connections set for the agent: each enabled http route's own
 * URL and token variables, the npm route's npm settings, and the GitHub token
 * placeholder. Follows the runtime's rules (lib/child-env.ts applyRouteEnvVars
 * and npmRouteEnvVars): the first route by name takes a variable, and a value
 * the operator supplies wins.
 */
export function connectionEnvVars(
  input: ConnectionEnvInput,
): ConnectionEnvVar[] {
  const enabled = input.routes
    .filter((r) => r.enabled !== false)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out: ConnectionEnvVar[] = [];
  // A PAT is hidden for a gh or git route; an App token only through gh.
  const github = input.hasGithubApp
    ? enabled.some((r) => r.kind === "gh")
    : input.hasGithubPat &&
      enabled.some((r) => r.kind === "gh" || r.kind === "git");
  if (github) {
    out.push({
      name: "GH_TOKEN",
      placeholder: BROKER_PLACEHOLDER_TOKEN,
      source: "GitHub",
    });
  }
  const claimed = new Set<string>();
  for (const r of enabled) {
    const { urlEnvVar, tokenEnvVar } = r;
    // The runtime does not serve the removed agent-env source.
    if (r.kind !== "http" || r.credentialSource.startsWith("agent-env:")) {
      continue;
    }
    if (!urlEnvVar) continue;
    const names = tokenEnvVar ? [urlEnvVar, tokenEnvVar] : [urlEnvVar];
    if (
      names.some((n) => routeEnvVarNameProblem(n) !== null || claimed.has(n))
    ) {
      continue;
    }
    for (const n of names) claimed.add(n);
    // A supplied URL keeps the route's placeholder from being sent to it.
    if (input.suppliedNames.has(urlEnvVar)) continue;
    const source = `Route ${r.name}`;
    out.push({
      name: urlEnvVar,
      placeholder: `<broker address>/${r.name}`,
      source,
    });
    if (tokenEnvVar && !input.suppliedNames.has(tokenEnvVar)) {
      out.push({
        name: tokenEnvVar,
        placeholder: BROKER_PLACEHOLDER_TOKEN,
        source,
      });
    }
  }
  // As the runtime: one npm route, on a served source, with scopes.
  const npm = enabled.find(
    (r) =>
      r.kind === "npm" &&
      r.scopes?.length &&
      (r.credentialSource === "literal" ||
        r.credentialSource.startsWith("secret:")),
  );
  if (npm) {
    const { name, upstream = "", scopes = [], credentialSource } = npm;
    const route = { name, upstream, scopes, credentialSource };
    for (const v of npmRouteEnvVars(
      "<broker address>",
      route,
      input.suppliedNames,
    )) {
      if (claimed.has(v.name)) continue;
      out.push({
        name: v.name,
        placeholder: v.value,
        source: `Route ${name}`,
      });
    }
  }
  return out;
}

/** The read-only "Set by connections" card. */
export function renderConnectionEnvCard(
  vars: readonly ConnectionEnvVar[],
  connectionsHref: string,
): string {
  const rows =
    vars.length === 0
      ? `<tr><td colspan="3" class="empty-state">No connection sets a variable.</td></tr>`
      : vars
          .map(
            (v) => `<tr data-connection-env="${escapeHtml(v.name)}">
      <td class="mono">${escapeHtml(v.name)}</td>
      <td class="mono" style="color:var(--vos-text-muted)">${escapeHtml(v.placeholder)}</td>
      <td><a href="${escapeHtml(connectionsHref)}">${escapeHtml(v.source)}</a></td>
    </tr>`,
          )
          .join("\n");
  return `<div class="card" id="connection-env-vars">
      <div class="card-title">Set by connections</div>
      <p style="font-size:13px;margin-bottom:12px">The agent gets these placeholders from its connections. There is nothing to add as a variable.</p>
      <div class="data-table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Placeholder</th>
              <th>Set by</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>
    </div>`;
}
