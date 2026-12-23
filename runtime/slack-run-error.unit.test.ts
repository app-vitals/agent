import "./test-support/test-env.ts";
import { describe, expect, test } from "bun:test";
import { RunError, RunTimeoutError } from "./agent-run/types.ts";
import { ClaudeRunError } from "./claude.ts";
import { formatRunErrorForSlack, type RunErrorClassifier } from "./slack.ts";

describe("formatRunErrorForSlack wording hook", () => {
  const rateLimit = new RunError("x", 429, "slow down", "s");

  test("default wording is unchanged without a classifier", () => {
    expect(formatRunErrorForSlack(rateLimit)).toBe(
      ":warning: Rate-limited by Anthropic — try again in a moment.\n\n_Detail:_ slow down",
    );
    expect(formatRunErrorForSlack(new RunTimeoutError(120_000))).toContain(
      "Session timed out after 2 minutes",
    );
  });

  test("a classifier result replaces the default lead", () => {
    const classifier: RunErrorClassifier = (err) =>
      err instanceof RunError && err.apiErrorStatus === 429
        ? { lead: ":warning: Rate-limited by the provider.", known: true }
        : undefined;
    expect(formatRunErrorForSlack(rateLimit, classifier)).toBe(
      ":warning: Rate-limited by the provider.\n\n_Detail:_ slow down",
    );
  });

  test("a classifier returning undefined falls through to the default", () => {
    expect(formatRunErrorForSlack(rateLimit, () => undefined)).toBe(
      formatRunErrorForSlack(rateLimit),
    );
  });

  test("the Claude-named error class is the same neutral class", () => {
    expect(ClaudeRunError).toBe(RunError);
  });
});
