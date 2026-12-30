/**
 * admin/src/model-sign-in.unit.test.ts
 * Format checks, method inference and what each method delivers.
 */

import { describe, expect, it } from "bun:test";
import {
  activeModelSignIn,
  applyModelSignIn,
  checkModelSignInBaseUrl,
  checkModelSignInValue,
  inferModelSignIn,
  isModelSignInMethod,
  type ModelSignInMethod,
  modelSignInRequiredEnv,
  modelSignInUnfit,
} from "./model-sign-in.ts";

const OAUTH = "sk-ant-oat01-made-up";
const API = "sk-ant-api03-made-up";
const OPENAI = "sk-proj-made-up";

describe("checkModelSignInValue", () => {
  it("accepts the right kind of token, trimmed", () => {
    expect(checkModelSignInValue("claude_subscription", ` ${OAUTH}\n`)).toBe(
      OAUTH,
    );
    expect(checkModelSignInValue("claude_api_key", API)).toBe(API);
    expect(checkModelSignInValue("codex_api_key", OPENAI)).toBe(OPENAI);
    expect(checkModelSignInValue("gateway", "made-up-gateway-token")).toBe(
      "made-up-gateway-token",
    );
  });

  it.each([
    ["claude_subscription", API, /subscription token starts with sk-ant-oat/],
    ["claude_subscription", OPENAI, /sk-ant-oat/],
    ["claude_api_key", OAUTH, /subscription token.*Claude subscription/i],
    ["claude_api_key", OPENAI, /sk-ant-api/],
    ["codex_api_key", API, /Anthropic/],
    ["codex_api_key", "made-up", /sk-/],
    ["gateway", OAUTH, /subscription token/i],
    ["claude_api_key", "sk-ant-api03 two words", /spaces or line breaks/],
    ["claude_api_key", "   ", /paste/i],
    ["host", API, /takes no value/],
    ["workload_identity", API, /takes no value/],
  ] as const)("rejects the wrong value for %s", (method, value, message) => {
    let error: Error | undefined;
    try {
      checkModelSignInValue(method, value);
    } catch (err) {
      error = err as Error;
    }
    expect(error?.message).toMatch(message);
    if (value.trim() !== "") expect(error?.message).not.toContain(value);
  });
});

describe("checkModelSignInBaseUrl", () => {
  it("accepts http and https addresses", () => {
    expect(checkModelSignInBaseUrl(" https://gateway.example.com/v1 ")).toBe(
      "https://gateway.example.com/v1",
    );
    expect(checkModelSignInBaseUrl("http://gateway.internal:8080")).toBe(
      "http://gateway.internal:8080",
    );
  });

  it.each([
    "",
    "gateway.example.com",
    "ftp://gateway.example.com",
    "https://user:made-up@gateway.example.com",
    "https://gateway.example.com/?key=made-up",
  ])("rejects %p", (value) => {
    expect(() => checkModelSignInBaseUrl(value)).toThrow(/gateway address/i);
  });
});

describe("inferModelSignIn", () => {
  const infer = (
    names: string[],
    opts: Partial<Parameters<typeof inferModelSignIn>[0]> = {},
  ) =>
    inferModelSignIn({
      names: new Set(names),
      runtime: "claude",
      selfHosted: false,
      federated: false,
      ...opts,
    });

  it("reads the method from what the agent has", () => {
    expect(infer(["CLAUDE_CODE_OAUTH_TOKEN"])).toBe("claude_subscription");
    expect(infer(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"])).toBe(
      "claude_api_key",
    );
    expect(infer(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"])).toBe(
      "gateway",
    );
    expect(infer(["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"])).toBe("gateway");
    expect(infer(["CODEX_API_KEY"], { runtime: "codex" })).toBe(
      "codex_api_key",
    );
  });

  it("uses workload identity for federated agents and the host for self-hosted ones", () => {
    expect(infer([], { federated: true })).toBe("workload_identity");
    expect(infer([], { selfHosted: true })).toBe("host");
    expect(infer([], { selfHosted: true, runtime: "codex" })).toBe("host");
    expect(infer(["ANTHROPIC_API_KEY"], { selfHosted: true })).toBe(
      "claude_api_key",
    );
  });

  it("infers nothing for an in-cluster agent with no credential", () => {
    expect(infer([])).toBeNull();
    expect(infer(["ANTHROPIC_BASE_URL"])).toBeNull();
    expect(infer(["CLAUDE_CODE_OAUTH_TOKEN"], { runtime: "codex" })).toBeNull();
  });
});

describe("modelSignInRequiredEnv", () => {
  it("lists only what the method needs", () => {
    expect(modelSignInRequiredEnv("claude_subscription")).toEqual([
      "CLAUDE_CODE_OAUTH_TOKEN",
    ]);
    expect(modelSignInRequiredEnv("gateway")).toEqual([
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_AUTH_TOKEN",
    ]);
    expect(modelSignInRequiredEnv("host")).toEqual([]);
    expect(modelSignInRequiredEnv("workload_identity")).toEqual([]);
  });
});

describe("modelSignInUnfit", () => {
  const CLAUDE: ModelSignInMethod[] = [
    "claude_subscription",
    "claude_api_key",
    "gateway",
  ];
  const inCluster = { runtime: "claude", selfHosted: false, federated: true };

  it.each(CLAUDE)("refuses %s on a federated in-cluster agent", (method) => {
    expect(modelSignInUnfit(method, inCluster)).toMatch(
      /takes no Claude credential/,
    );
    expect(modelSignInUnfit(method, { ...inCluster, federated: false })).toBe(
      null,
    );
  });

  it.each(CLAUDE)("allows %s on a federated self-hosted agent", (method) => {
    expect(modelSignInUnfit(method, { ...inCluster, selfHosted: true })).toBe(
      null,
    );
  });

  it("allows Codex, workload identity and the host on a federated agent", () => {
    const codex = { ...inCluster, runtime: "codex" };
    expect(modelSignInUnfit("codex_api_key", codex)).toBeNull();
    expect(modelSignInUnfit("codex_api_key", inCluster)).toBeNull();
    expect(modelSignInUnfit("workload_identity", inCluster)).toBeNull();
    expect(modelSignInUnfit("host", inCluster)).toBeNull();
  });

  it("refuses workload identity without federation", () => {
    for (const selfHosted of [false, true]) {
      expect(
        modelSignInUnfit("workload_identity", {
          runtime: "claude",
          selfHosted,
          federated: false,
        }),
      ).toMatch(/does not use workload identity/);
    }
  });
});

describe("activeModelSignIn", () => {
  const agent = { runtime: "claude", selfHosted: false, federated: false };

  it("is the stored method while the agent can use it", () => {
    expect(activeModelSignIn("claude_api_key", agent)?.id).toBe(
      "claude_api_key",
    );
    expect(activeModelSignIn("host", agent)?.id).toBe("host");
    expect(activeModelSignIn(null, agent)).toBeUndefined();
  });

  it("is none after the runtime or federation changed", () => {
    expect(activeModelSignIn("codex_api_key", agent)).toBeUndefined();
    expect(activeModelSignIn("workload_identity", agent)).toBeUndefined();
    expect(
      activeModelSignIn("claude_api_key", { ...agent, federated: true }),
    ).toBeUndefined();
  });
});

describe("applyModelSignIn", () => {
  const env = {
    CLAUDE_CODE_OAUTH_TOKEN: OAUTH,
    ANTHROPIC_API_KEY: API,
    ANTHROPIC_AUTH_TOKEN: "made-up-gateway-token",
    ANTHROPIC_BASE_URL: "https://gateway.example.com",
    CODEX_API_KEY: OPENAI,
    WIDGET: "1",
  };
  const apply = (
    method: string | null,
    opts: Partial<Parameters<typeof applyModelSignIn>[0]> = {},
  ) =>
    applyModelSignIn({
      env,
      method,
      selfHosted: false,
      federated: false,
      ...opts,
    });

  it("leaves the env itself for an agent with no method", () => {
    expect(apply(null)).toBe(env);
    expect(apply("not-a-method")).toBe(env);
  });

  it("delivers only the chosen method's credential", () => {
    expect(apply("claude_api_key")).toEqual({
      ANTHROPIC_API_KEY: API,
      WIDGET: "1",
    });
    expect(apply("gateway")).toEqual({
      ANTHROPIC_AUTH_TOKEN: "made-up-gateway-token",
      ANTHROPIC_BASE_URL: "https://gateway.example.com",
      WIDGET: "1",
    });
    expect(apply("host")).toEqual({ WIDGET: "1" });
  });

  it("puts a picked secret under the method's variable", () => {
    expect(
      apply("claude_subscription", { picked: { value: "shared-made-up" } }),
    ).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "shared-made-up", WIDGET: "1" });
    // A picked secret that cannot be read never falls back to an older value.
    expect(apply("claude_api_key", { picked: { value: null } })).toEqual({
      WIDGET: "1",
    });
  });

  it("ignores a method the agent's runtime or setup cannot use", () => {
    const codex = { ...env, SHIPWRIGHT_AGENT_RUNTIME: "codex" };
    expect(apply("claude_api_key", { env: codex })).toBe(codex);
    expect(apply("codex_api_key")).toBe(env);
    expect(apply("workload_identity")).toBe(env);
    expect(apply("workload_identity", { federated: true })).toEqual({
      WIDGET: "1",
    });
  });

  it("still strips other credentials for a Claude method on a federated agent", () => {
    expect(apply("claude_api_key", { federated: true })).toEqual({
      ANTHROPIC_API_KEY: API,
      WIDGET: "1",
    });
  });
});

describe("isModelSignInMethod", () => {
  it("knows the six methods", () => {
    for (const m of [
      "claude_subscription",
      "claude_api_key",
      "gateway",
      "codex_api_key",
      "workload_identity",
      "host",
    ]) {
      expect(isModelSignInMethod(m)).toBe(true);
    }
    expect(isModelSignInMethod("oauth")).toBe(false);
  });
});
