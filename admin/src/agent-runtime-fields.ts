/**
 * admin/src/agent-runtime-fields.ts
 * The agent runtime selector and the Codex env fields, as admin presents them.
 * They are ordinary AgentEnv rows (so they round-trip through the env API and
 * the config bundle); this module names them, validates the selector and
 * decides when the admin UI warns about tool rules.
 */

import { UnprocessableEntityError } from "./errors.ts";

/** Env key that selects the agent runtime. */
export const RUNTIME_ENV_KEY: string = "SHIPWRIGHT_AGENT_RUNTIME";
/** Env key for the Codex model. */
export const CODEX_MODEL_ENV_KEY: string = "CODEX_MODEL";
/** Env key for the Codex API key (a secret, encrypted and masked like the others). */
export const CODEX_API_KEY_ENV_KEY: string = "CODEX_API_KEY";

/** Runtimes an agent can run on. */
export const AGENT_RUNTIMES: readonly string[] = ["claude", "codex"];

/** Why custom tool rows do nothing under Codex; shown in the admin UI. */
export const CODEX_TOOL_RULE_WARNING: string =
  "This agent runs on Codex, where tool rules are not enforced: the container is the boundary. The custom tool rows below have no effect.";

/** Reject a runtime selector value that is not `claude` or `codex`. */
export function assertValidRuntimeSelector(env: Record<string, string>): void {
  const value = env[RUNTIME_ENV_KEY];
  if (value === undefined) return;
  if (!AGENT_RUNTIMES.includes(value)) {
    throw new UnprocessableEntityError(
      `${RUNTIME_ENV_KEY} must be one of: ${AGENT_RUNTIMES.join(", ")}`,
    );
  }
}

/** One tool row, as far as the warning is concerned. */
export interface ToolRuleRow {
  source?: string;
}

/**
 * The warning to show, or null: only for runtime `codex` with at least one
 * custom tool row (template rows are not the operator's own rules).
 */
export function codexToolRuleWarning(
  env: Record<string, string>,
  tools: readonly ToolRuleRow[],
): string | null {
  if (env[RUNTIME_ENV_KEY] !== "codex") return null;
  return tools.some((t) => (t.source ?? "custom") === "custom")
    ? CODEX_TOOL_RULE_WARNING
    : null;
}
