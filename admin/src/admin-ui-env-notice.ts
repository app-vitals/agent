// The env editor's notice: what the agent can read of the values set there.
// The names come from the lists the runtime's child env filter uses
// (lib/child-env.ts), so the notice follows the filter.

import {
  BROKER_PLACEHOLDER_ENV_VARS,
  MAPPED_ENV_VARS,
  RUNTIME_ONLY_ENV_VARS,
  RUNTIME_SCOPED_ENV_VARS,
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

function nameList(names: readonly string[]): string {
  const items = names.map((n) => `<span class="mono">${escapeHtml(n)}</span>`);
  const last = items.pop() ?? "";
  return items.length === 0 ? last : `${items.join(", ")} and ${last}`;
}

export function renderEnvVisibilityNotice(
  envVars: Readonly<Record<string, string>>,
): string {
  const unreadable = unreadableEnvNames(envVars);
  const brokered = BROKER_PLACEHOLDER_ENV_VARS.filter(
    (n) => !unreadable.includes(n),
  );
  return `<div class="alert alert-warning" id="env-visibility-notice">
        Values set here are available to the agent's session and to any code it runs.
        Only add credentials you want the agent to have.
        <p style="margin:8px 0 0">The agent cannot read values set under these names: ${nameList(unreadable)}.</p>
        <p style="margin:8px 0 0">While the credential broker serves ${nameList(brokered)}, the agent gets a placeholder instead of the value.</p>
      </div>`;
}
