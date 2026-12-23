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

/** Why custom tool rows do nothing under Codex; shown in the admin UI. */
export const CODEX_TOOL_RULE_WARNING: string =
  "This agent runs on Codex, where tool rules are not enforced: the container is the boundary. The custom tool rows below have no effect.";

/** One env row the Runtime card edits for a runtime. */
export interface RuntimeEnvField {
  /** Env key the field reads and writes (the name the runtime reads). */
  key: string;
  /** Human label. */
  label: string;
  /** DOM id of the input. */
  inputId: string;
  /** Stored encrypted and masked: rendered as a password input, never echoed. */
  secret: boolean;
  /** Placeholder for a non-secret field with no stored value. */
  placeholder?: string;
  /** A credential the server rejects for in-cluster agents under Anthropic federation. */
  hiddenUnderFederation?: boolean;
}

/** One runtime an agent can run on, with the fields its Runtime card shows. */
export interface RuntimeDefinition {
  /** Value of the runtime selector env row. */
  id: string;
  /** Human name. */
  label: string;
  fields: readonly RuntimeEnvField[];
  /** Set when the runtime does not enforce custom tool rules; the admin UI shows it. */
  toolRuleWarning?: string;
}

/** Per-runtime field table; a new runtime is one more entry. */
export const RUNTIME_DEFINITIONS: readonly RuntimeDefinition[] = [
  {
    id: "claude",
    label: "Claude",
    fields: [
      {
        key: "ANTHROPIC_MODEL",
        label: "Claude model",
        inputId: "agent-claude-model",
        secret: false,
        placeholder: "ANTHROPIC_MODEL",
      },
      {
        key: "ANTHROPIC_FALLBACK_MODEL",
        label: "Claude fallback model",
        inputId: "agent-claude-fallback-model",
        secret: false,
        placeholder: "ANTHROPIC_FALLBACK_MODEL",
      },
      {
        key: "ANTHROPIC_EFFORT_LEVEL",
        label: "Claude effort",
        inputId: "agent-claude-effort",
        secret: false,
        placeholder: "ANTHROPIC_EFFORT_LEVEL",
      },
      {
        key: "ANTHROPIC_API_KEY",
        label: "Anthropic API key",
        inputId: "agent-claude-api-key",
        secret: true,
        placeholder: "ANTHROPIC_API_KEY",
        hiddenUnderFederation: true,
      },
      {
        key: "CLAUDE_CODE_OAUTH_TOKEN",
        label: "Claude Code OAuth token",
        inputId: "agent-claude-oauth-token",
        secret: true,
        placeholder: "CLAUDE_CODE_OAUTH_TOKEN",
        hiddenUnderFederation: true,
      },
    ],
  },
  {
    id: "codex",
    label: "Codex",
    fields: [
      {
        key: CODEX_MODEL_ENV_KEY,
        label: "Codex model",
        inputId: "agent-codex-model",
        secret: false,
        placeholder: CODEX_MODEL_ENV_KEY,
      },
      {
        key: CODEX_API_KEY_ENV_KEY,
        label: "Codex API key",
        inputId: "agent-codex-api-key",
        secret: true,
        placeholder: CODEX_API_KEY_ENV_KEY,
      },
    ],
    toolRuleWarning: CODEX_TOOL_RULE_WARNING,
  },
];

/** Runtimes an agent can run on, from the field table. */
export const AGENT_RUNTIMES: readonly string[] = RUNTIME_DEFINITIONS.map(
  (r) => r.id,
);

/** Placeholder shown on a secret field that already has a stored value. */
export const SECRET_SET_PLACEHOLDER: string =
  "Set \u2014 enter a new value to replace";

/** Options for {@link runtimeFields}. */
export interface RuntimeFieldsOptions {
  /** Anthropic federation is enabled: hide the credential fields. */
  anthropicFederationEnabled?: boolean;
}

/** The fields to show for a runtime; empty for an unknown runtime. */
export function runtimeFields(
  runtimeId: string,
  opts?: RuntimeFieldsOptions,
): RuntimeEnvField[] {
  const def = RUNTIME_DEFINITIONS.find((r) => r.id === runtimeId);
  if (!def) return [];
  return def.fields.filter(
    (f) => !(opts?.anthropicFederationEnabled && f.hiddenUnderFederation),
  );
}

/** One rendered field state: what the input shows (never a secret's stored value). */
export interface RuntimeFieldView {
  field: RuntimeEnvField;
  /** Input value: empty for a secret, the stored value otherwise. */
  value: string;
  placeholder: string;
  /** A secret field with a stored value. */
  isSet: boolean;
}

/** Resolve a runtime's fields against an agent's env for rendering. */
export function runtimeFieldViews(
  runtimeId: string,
  env: Record<string, string>,
  opts?: RuntimeFieldsOptions,
): RuntimeFieldView[] {
  return runtimeFields(runtimeId, opts).map((field) => {
    const stored = env[field.key];
    if (field.secret) {
      const isSet = Boolean(stored);
      return {
        field,
        value: "",
        placeholder: isSet ? SECRET_SET_PLACEHOLDER : (field.placeholder ?? ""),
        isSet,
      };
    }
    return {
      field,
      value: stored ?? "",
      placeholder: field.placeholder ?? "",
      isSet: false,
    };
  });
}

/** OpenAPI description of the runtime selector and each runtime's env keys. */
export function runtimeEnvFieldsDescription(): string {
  const groups = RUNTIME_DEFINITIONS.map((r) => {
    const keys = r.fields
      .map((f) => `\`${f.key}\`${f.secret ? " (secret)" : ""}`)
      .join(", ");
    return `\`${r.id}\`: ${keys}`;
  }).join("; ");
  return `Runtime env keys: \`${RUNTIME_ENV_KEY}\` selects the runtime (${AGENT_RUNTIMES.map((r) => `\`${r}\``).join(", ")}). Per runtime: ${groups}.`;
}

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
 * The tool-rule warning to show, or null: only for a runtime whose table entry
 * carries one, with at least one custom tool row (template rows are not the
 * operator's own rules).
 */
export function runtimeToolRuleWarning(
  env: Record<string, string>,
  tools: readonly ToolRuleRow[],
): string | null {
  const warning = RUNTIME_DEFINITIONS.find(
    (r) => r.id === env[RUNTIME_ENV_KEY],
  )?.toolRuleWarning;
  if (!warning) return null;
  return tools.some((t) => (t.source ?? "custom") === "custom")
    ? warning
    : null;
}

/** Alias kept for existing callers: the warning currently exists only for Codex. */
export const codexToolRuleWarning: typeof runtimeToolRuleWarning =
  runtimeToolRuleWarning;
