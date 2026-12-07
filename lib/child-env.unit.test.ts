import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  buildChildEnv,
  CHILD_ALLOWED_SECRET_ENV_VARS,
  MAPPED_ENV_VARS,
  RUNTIME_ONLY_ENV_VARS,
  resetChildEnvWarning,
} from "./child-env.ts";
import { SECRET_ENV_VARS } from "./secret-env-vars.ts";

describe("buildChildEnv", () => {
  test("removes every runtime-only key and keeps all others", () => {
    const env: Record<string, string> = { PATH: "/bin", MY_OPERATOR_VAR: "x" };
    for (const k of RUNTIME_ONLY_ENV_VARS) env[k] = "secret";
    for (const k of CHILD_ALLOWED_SECRET_ENV_VARS) env[k] = "ok";
    // The agent key only reaches the child via the tools key (no fallback).
    env.SHIPWRIGHT_AGENT_TOOLS_API_KEY = "ok";
    const child = buildChildEnv(env);
    for (const k of RUNTIME_ONLY_ENV_VARS) expect(k in child).toBe(false);
    for (const k of CHILD_ALLOWED_SECRET_ENV_VARS) expect(child[k]).toBe("ok");
    expect(child.PATH).toBe("/bin");
    expect(child.MY_OPERATOR_VAR).toBe("x");
  });

  test("RUNTIME_ONLY_ENV_VARS is exactly the runtime-consumed set", () => {
    expect([...(RUNTIME_ONLY_ENV_VARS as readonly string[])].sort()).toEqual(
      [
        "GH_APP_PRIVATE_KEY",
        "GH_APP_CLIENT_SECRET",
        "SLACK_BOT_TOKEN",
        "SLACK_APP_TOKEN",
        "SLACK_SIGNING_SECRET",
        "SLACK_CLIENT_SECRET",
        "SENTRY_DSN",
        "GROQ_API_KEY",
        "ELEVENLABS_API_KEY",
      ].sort(),
    );
  });

  test("service-side secrets pass through when an operator set them on the agent", () => {
    const names = [
      "SLACK_ADMIN_TOKEN",
      "SHIPWRIGHT_ADMIN_API_KEYS",
      "SHIPWRIGHT_ENCRYPTION_KEY",
      "SHIPWRIGHT_SESSION_SECRET",
      "SHIPWRIGHT_ADMIN_VAPID_PRIVATE_KEY",
      "SHIPWRIGHT_ADMIN_PUSH_WEBHOOK_TOKEN",
      "SHIPWRIGHT_CHAT_PUSH_WEBHOOK_TOKEN",
      "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
      "SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN",
      "GOOGLE_CLIENT_SECRET",
    ];
    const env = Object.fromEntries(names.map((n) => [n, "v"]));
    const child = buildChildEnv(env);
    for (const n of names) expect(child[n]).toBe("v");
  });

  test("drops SENTRY_DSN, which is runtime-only but not a secret-shaped var", () => {
    const child = buildChildEnv({ SENTRY_DSN: "https://x@sentry.invalid/1" });
    expect("SENTRY_DSN" in child).toBe(false);
  });

  test("extra is applied last and wins, even over a runtime-only key", () => {
    const child = buildChildEnv(
      { A: "1", GH_APP_PRIVATE_KEY: "k" },
      { A: "2", GH_APP_PRIVATE_KEY: "override" },
    );
    expect(child.A).toBe("2");
    expect(child.GH_APP_PRIVATE_KEY).toBe("override");
  });

  test("regression: SLACK_BOT_TOKEN is absent from the child env", () => {
    const child = buildChildEnv({
      SLACK_BOT_TOKEN: "xoxb-secret",
      PATH: "/bin",
    });
    expect("SLACK_BOT_TOKEN" in child).toBe(false);
    expect(child.PATH).toBe("/bin");
  });

  test("does not mutate the input env", () => {
    const env = { SLACK_SIGNING_SECRET: "s" };
    buildChildEnv(env);
    expect(env.SLACK_SIGNING_SECRET).toBe("s");
  });
});

describe("secret classification", () => {
  const runtimeOnly: readonly string[] = RUNTIME_ONLY_ENV_VARS;
  const childAllowed: readonly string[] = CHILD_ALLOWED_SECRET_ENV_VARS;
  const mapped: readonly string[] = MAPPED_ENV_VARS;

  test.each([...SECRET_ENV_VARS])("%s is in exactly one list", (name) => {
    const count =
      Number(runtimeOnly.includes(name)) +
      Number(childAllowed.includes(name)) +
      Number(mapped.includes(name));
    expect(count).toBe(1);
  });
});

describe("buildChildEnv tools-token mapping", () => {
  let errorLog: ReturnType<typeof spyOn>;
  beforeEach(() => {
    resetChildEnvWarning();
    errorLog = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errorLog.mockRestore());

  test("MAPPED_ENV_VARS is the tools key and is not also pass-through", () => {
    expect([...MAPPED_ENV_VARS]).toEqual(["SHIPWRIGHT_AGENT_TOOLS_API_KEY"]);
    for (const k of MAPPED_ENV_VARS)
      expect(
        (CHILD_ALLOWED_SECRET_ENV_VARS as readonly string[]).includes(k),
      ).toBe(false);
  });

  test("with the tools key set, the child gets it as the agent key and not under its own name", () => {
    const env = {
      SHIPWRIGHT_AGENT_API_KEY: "pod-key",
      SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-key",
    };
    const child = buildChildEnv(env);
    expect(child.SHIPWRIGHT_AGENT_API_KEY).toBe("tools-key");
    expect("SHIPWRIGHT_AGENT_TOOLS_API_KEY" in child).toBe(false);
    expect(env.SHIPWRIGHT_AGENT_API_KEY).toBe("pod-key");
    expect(env.SHIPWRIGHT_AGENT_TOOLS_API_KEY).toBe("tools-key");
    expect(errorLog).not.toHaveBeenCalled();
  });

  test("without the tools key, the child gets no agent key and one error is logged per process", () => {
    const env = { SHIPWRIGHT_AGENT_API_KEY: "pod-key" };
    expect("SHIPWRIGHT_AGENT_API_KEY" in buildChildEnv(env)).toBe(false);
    expect("SHIPWRIGHT_AGENT_API_KEY" in buildChildEnv(env)).toBe(false);
    expect(env.SHIPWRIGHT_AGENT_API_KEY).toBe("pod-key");
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  test("an empty tools key counts as absent", () => {
    const child = buildChildEnv({
      SHIPWRIGHT_AGENT_API_KEY: "pod-key",
      SHIPWRIGHT_AGENT_TOOLS_API_KEY: "",
    });
    expect("SHIPWRIGHT_AGENT_API_KEY" in child).toBe(false);
    expect("SHIPWRIGHT_AGENT_TOOLS_API_KEY" in child).toBe(false);
  });
});
