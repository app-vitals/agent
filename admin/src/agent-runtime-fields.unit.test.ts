import { describe, expect, it } from "bun:test";
import { SECRET_ENV_VARS } from "@app-vitals/agent-lib/secret-env-vars";
import {
  assertValidRuntimeSelector,
  CODEX_API_KEY_ENV_KEY,
  codexToolRuleWarning,
} from "./agent-runtime-fields.ts";
import { UnprocessableEntityError } from "./errors.ts";

describe("agent runtime fields", () => {
  it("accepts claude, codex and an absent selector", () => {
    expect(() => assertValidRuntimeSelector({})).not.toThrow();
    expect(() =>
      assertValidRuntimeSelector({ SHIPWRIGHT_AGENT_RUNTIME: "claude" }),
    ).not.toThrow();
    expect(() =>
      assertValidRuntimeSelector({ SHIPWRIGHT_AGENT_RUNTIME: "codex" }),
    ).not.toThrow();
  });

  it("rejects an unknown runtime with a 422", () => {
    expect(() =>
      assertValidRuntimeSelector({ SHIPWRIGHT_AGENT_RUNTIME: "gpt" }),
    ).toThrow(UnprocessableEntityError);
  });

  it("treats the Codex API key as a secret", () => {
    expect(SECRET_ENV_VARS as readonly string[]).toContain(
      CODEX_API_KEY_ENV_KEY,
    );
  });

  it("warns only for codex with a custom tool row", () => {
    const codex = { SHIPWRIGHT_AGENT_RUNTIME: "codex" };
    expect(codexToolRuleWarning(codex, [{ source: "custom" }])).not.toBeNull();
    expect(codexToolRuleWarning(codex, [{}])).not.toBeNull();
    expect(codexToolRuleWarning(codex, [{ source: "template" }])).toBeNull();
    expect(codexToolRuleWarning(codex, [])).toBeNull();
    expect(
      codexToolRuleWarning({ SHIPWRIGHT_AGENT_RUNTIME: "claude" }, [{}]),
    ).toBeNull();
  });
});
