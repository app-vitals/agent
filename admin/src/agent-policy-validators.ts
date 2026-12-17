/**
 * admin/src/agent-policy-validators.ts
 * CFGUX-8.3: the one validation of the agent policy fields. The agent update
 * API (agents.ts) and the template field registry (agent-template-fields.ts)
 * both call it, so a value is valid for a template exactly when it is valid
 * for an agent.
 */

export interface PolicyIntegerBounds {
  min: number;
  /** Absent means no upper bound. */
  max?: number;
}

export const POLICY_INTEGER_BOUNDS: Readonly<
  Record<PolicyIntegerKey, PolicyIntegerBounds>
> = {
  minConfidence: { min: 0, max: 100 },
  maxFindings: { min: 1 },
  cleanupAfterDays: { min: 0 },
  reviewRetentionDays: { min: 0, max: 3650 },
};

export type PolicyIntegerKey =
  | "minConfidence"
  | "maxFindings"
  | "cleanupAfterDays"
  | "reviewRetentionDays";

export type PolicyBooleanKey =
  | "autoPostReviews"
  | "allowSelfReview"
  | "cleanupMergedWorktrees";

export const POLICY_BOOLEAN_KEYS: readonly PolicyBooleanKey[] = [
  "autoPostReviews",
  "allowSelfReview",
  "cleanupMergedWorktrees",
];

/** Why `value` is not valid for the integer policy field, or undefined when it is. */
export function policyIntegerError(
  key: PolicyIntegerKey,
  value: unknown,
): string | undefined {
  const { min, max } = POLICY_INTEGER_BOUNDS[key];
  const ok =
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    (max === undefined || value <= max);
  if (ok) return undefined;
  return max === undefined
    ? `${key} must be an integer of at least ${min}`
    : `${key} must be an integer between ${min} and ${max}`;
}

/** Why `value` is not valid for the boolean policy field, or undefined when it is. */
export function policyBooleanError(
  key: PolicyBooleanKey,
  value: unknown,
): string | undefined {
  return typeof value === "boolean" ? undefined : `${key} must be a boolean`;
}
