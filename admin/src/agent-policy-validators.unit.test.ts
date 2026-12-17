/**
 * admin/src/agent-policy-validators.unit.test.ts
 * CFGUX-8.3: the shared validators for the agent policy fields.
 */

import { describe, expect, it } from "bun:test";
import {
  POLICY_BOOLEAN_KEYS,
  POLICY_INTEGER_BOUNDS,
  policyBooleanError,
  policyIntegerError,
} from "./agent-policy-validators.ts";

describe("policyIntegerError", () => {
  it("accepts values at and inside the bounds", () => {
    expect(policyIntegerError("minConfidence", 0)).toBeUndefined();
    expect(policyIntegerError("minConfidence", 100)).toBeUndefined();
    expect(policyIntegerError("maxFindings", 1)).toBeUndefined();
    expect(policyIntegerError("maxFindings", 500)).toBeUndefined();
    expect(policyIntegerError("cleanupAfterDays", 0)).toBeUndefined();
    expect(policyIntegerError("reviewRetentionDays", 3650)).toBeUndefined();
  });

  it("rejects out-of-range values with the field's message", () => {
    expect(policyIntegerError("minConfidence", 101)).toBe(
      "minConfidence must be an integer between 0 and 100",
    );
    expect(policyIntegerError("minConfidence", -1)).toBe(
      "minConfidence must be an integer between 0 and 100",
    );
    expect(policyIntegerError("maxFindings", 0)).toBe(
      "maxFindings must be an integer of at least 1",
    );
    expect(policyIntegerError("cleanupAfterDays", -1)).toBe(
      "cleanupAfterDays must be an integer of at least 0",
    );
    expect(policyIntegerError("reviewRetentionDays", 3651)).toBe(
      "reviewRetentionDays must be an integer between 0 and 3650",
    );
  });

  it("rejects non-integers and non-numbers", () => {
    for (const bad of [
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "5",
      null,
      true,
    ]) {
      expect(policyIntegerError("maxFindings", bad)).toBeDefined();
    }
  });

  it("covers every integer policy key", () => {
    expect(Object.keys(POLICY_INTEGER_BOUNDS).sort()).toEqual([
      "cleanupAfterDays",
      "maxFindings",
      "minConfidence",
      "reviewRetentionDays",
    ]);
  });
});

describe("policyBooleanError", () => {
  it("accepts booleans and rejects everything else", () => {
    expect(policyBooleanError("autoPostReviews", true)).toBeUndefined();
    expect(policyBooleanError("autoPostReviews", false)).toBeUndefined();
    for (const bad of ["true", 1, 0, null]) {
      expect(policyBooleanError("allowSelfReview", bad)).toBe(
        "allowSelfReview must be a boolean",
      );
    }
    expect(POLICY_BOOLEAN_KEYS).toEqual([
      "autoPostReviews",
      "allowSelfReview",
      "cleanupMergedWorktrees",
    ]);
  });
});
