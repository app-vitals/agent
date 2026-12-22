import "./test-support/test-env.ts";
import { describe, expect, test } from "bun:test";
import { RunError, RunTimeoutError } from "./agent-run/types.ts";
import {
  classifyCodexRunError,
  createRunErrorClassifier,
} from "./run-error-classifier.ts";
import { formatRunErrorForSlack } from "./slack.ts";

const codexEnv = { SHIPWRIGHT_AGENT_RUNTIME: "codex" };
const err = (status?: number) => new RunError("x", status, "detail", "s");

describe("classifyCodexRunError", () => {
  test.each([
    [429, "Rate-limited by OpenAI"],
    [503, "overloaded"],
    [529, "overloaded"],
    [500, "OpenAI API hiccup (500)"],
    [502, "OpenAI API hiccup (502)"],
    [504, "OpenAI API hiccup (504)"],
    [401, "CODEX_API_KEY"],
    [403, "CODEX_API_KEY"],
  ])("status %i is classified as known", (status, text) => {
    const c = classifyCodexRunError(err(status));
    expect(c?.known).toBe(true);
    expect(c?.lead).toContain(text);
    expect(c?.lead).not.toMatch(/anthropic|claude/i);
  });

  test("overload and server errors point at the OpenAI status page", () => {
    expect(classifyCodexRunError(err(529))?.lead).toContain(
      "status.openai.com",
    );
  });

  test("an unclassified error uses the neutral fallback", () => {
    const c = classifyCodexRunError(err(418));
    expect(c).toEqual({
      lead: ":warning: The agent runtime returned an error (418).",
      known: false,
    });
    expect(classifyCodexRunError(err())?.lead).toBe(
      ":warning: The agent runtime returned an error.",
    );
  });

  test("non-run errors fall through to the default", () => {
    expect(classifyCodexRunError(new RunTimeoutError(60_000))).toBeUndefined();
    expect(classifyCodexRunError(new Error("boom"))).toBeUndefined();
  });
});

describe("createRunErrorClassifier runtime selection", () => {
  test("codex runtime uses Codex wording", () => {
    const text = formatRunErrorForSlack(
      err(429),
      createRunErrorClassifier(() => codexEnv),
    );
    expect(text).toContain("Rate-limited by OpenAI");
    expect(text).not.toMatch(/anthropic|claude/i);
  });

  test.each([
    ["unset", {}],
    ["claude", { SHIPWRIGHT_AGENT_RUNTIME: "claude" }],
  ])("%s runtime keeps today's Claude wording", (_n, env) => {
    const classifier = createRunErrorClassifier(() => env);
    for (const s of [429, 529, 500, 401, 418]) {
      const e = err(s);
      expect(formatRunErrorForSlack(e, classifier)).toBe(
        formatRunErrorForSlack(e),
      );
    }
  });

  test("selection follows the live env on each call", () => {
    const env: Record<string, string | undefined> = {};
    const classifier = createRunErrorClassifier(() => env);
    expect(classifier(err(429))).toBeUndefined();
    env.SHIPWRIGHT_AGENT_RUNTIME = "codex";
    expect(classifier(err(429))?.lead).toContain("OpenAI");
  });
});
