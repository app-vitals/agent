import { describe, expect, it } from "bun:test";
import { allSecretEnvVars } from "@app-vitals/agent-lib/secret-env-vars";
import {
  assertValidRuntimeSelector,
  AGENT_RUNTIMES,
  CODEX_API_KEY_ENV_KEY,
  codexToolRuleWarning,
  RUNTIME_DEFINITIONS,
  runtimeEnvFieldsDescription,
  runtimeFields,
  runtimeFieldViews,
  runtimeToolRuleWarning,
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
    expect(allSecretEnvVars()).toContain(CODEX_API_KEY_ENV_KEY);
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

  it("names the runtime table's ids as the valid selector values", () => {
    expect(AGENT_RUNTIMES).toEqual(RUNTIME_DEFINITIONS.map((r) => r.id));
    expect(AGENT_RUNTIMES).toEqual(["claude", "codex"]);
  });

  it("claude shows model, fallback model, effort and both credentials", () => {
    expect(runtimeFields("claude").map((f) => f.key)).toEqual([
      "ANTHROPIC_MODEL",
      "ANTHROPIC_FALLBACK_MODEL",
      "ANTHROPIC_EFFORT_LEVEL",
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ]);
  });

  it("codex shows its model and API key", () => {
    expect(runtimeFields("codex").map((f) => f.key)).toEqual([
      "CODEX_MODEL",
      "CODEX_API_KEY",
    ]);
  });

  it("an unknown runtime has no fields", () => {
    expect(runtimeFields("gpt")).toEqual([]);
  });

  it("federation hides the Claude credentials only", () => {
    const fed = { anthropicFederationEnabled: true };
    expect(runtimeFields("claude", fed).map((f) => f.key)).toEqual([
      "ANTHROPIC_MODEL",
      "ANTHROPIC_FALLBACK_MODEL",
      "ANTHROPIC_EFFORT_LEVEL",
    ]);
    expect(runtimeFields("codex", fed)).toHaveLength(2);
  });

  it("secret views never carry the stored value", () => {
    const views = runtimeFieldViews("claude", {
      ANTHROPIC_MODEL: "m-1",
      ANTHROPIC_API_KEY: "***",
    });
    const model = views.find((v) => v.field.key === "ANTHROPIC_MODEL");
    const key = views.find((v) => v.field.key === "ANTHROPIC_API_KEY");
    const token = views.find((v) => v.field.key === "CLAUDE_CODE_OAUTH_TOKEN");
    expect(model?.value).toBe("m-1");
    expect(key?.value).toBe("");
    expect(key?.isSet).toBe(true);
    expect(key?.placeholder).toBe("Set \u2014 enter a new value to replace");
    expect(token?.isSet).toBe(false);
    expect(token?.placeholder).toBe("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("marks exactly the credential keys secret", () => {
    const secret = RUNTIME_DEFINITIONS.flatMap((r) => r.fields)
      .filter((f) => f.secret)
      .map((f) => f.key);
    expect(secret).toEqual([
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CODEX_API_KEY",
    ]);
  });

  it("the OpenAPI description lists every runtime's keys from the table", () => {
    const text = runtimeEnvFieldsDescription();
    for (const f of RUNTIME_DEFINITIONS.flatMap((r) => r.fields)) {
      expect(text).toContain(`\`${f.key}\``);
    }
    expect(text).toContain("SHIPWRIGHT_AGENT_RUNTIME");
  });

  it("the tool-rule warning comes from the table entry", () => {
    expect(
      runtimeToolRuleWarning({ SHIPWRIGHT_AGENT_RUNTIME: "codex" }, [{}]),
    ).toBe(RUNTIME_DEFINITIONS[1]?.toolRuleWarning ?? null);
    expect(runtimeToolRuleWarning({}, [{}])).toBeNull();
    expect(
      runtimeToolRuleWarning({ SHIPWRIGHT_AGENT_RUNTIME: "gpt" }, [{}]),
    ).toBeNull();
  });
});
