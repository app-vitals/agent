/**
 * lib/agent-condition-types.ts
 *
 * The agent condition types that are reported to the admin and shown on the
 * agent overview. Whoever starts a condition (the runtime, or an extension
 * through `AgentExtensionContext.conditions`) uses one of these types to make
 * it visible: the reporter leaves out any other type, and the admin rejects it.
 * The admin owns the wording shown for each one.
 */

export type AgentConditionType =
  | "model-login-rejected"
  | "github-login-rejected"
  | "github-login-missing"
  | "github-rate-limit";

export const AGENT_CONDITION_TYPES: readonly AgentConditionType[] = [
  "model-login-rejected",
  "github-login-rejected",
  "github-login-missing",
  "github-rate-limit",
];

export function isAgentConditionType(type: string): type is AgentConditionType {
  return (AGENT_CONDITION_TYPES as readonly string[]).includes(type);
}
