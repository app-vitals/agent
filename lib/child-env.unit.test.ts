import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  BROKER_PLACEHOLDER_ENV_VARS,
  BROKER_PLACEHOLDER_TOKEN,
  BROKER_ROUTABLE_URL_VARS,
  buildChildEnv,
  buildRuntimeGhEnv,
  CHILD_ALLOWED_SECRET_ENV_VARS,
  MAPPED_ENV_VARS,
  npmRouteEnvVars,
  RUNTIME_ONLY_ENV_VARS,
  RUNTIME_SCOPED_ENV_VARS,
  resetChildEnvWarning,
  routeEnvVarNameProblem,
  setChildEnvBrokerRouting,
  setChildEnvGhRouting,
  setChildEnvOperatorVars,
  setChildEnvPatHidden,
  setRuntimeGhPat,
} from "./child-env.ts";
import { RECORD_ONLY_CREDENTIAL_NAMES } from "./credential-source.ts";
import {
  ADDITIONAL_SECRET_ENV_VARS,
  SECRET_ENV_VARS,
} from "./secret-env-vars.ts";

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
        "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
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
  const placeholder: readonly string[] = BROKER_PLACEHOLDER_ENV_VARS;
  // Codex-only credentials: passed through only to a codex-runtime child.
  const codexScoped: readonly string[] = RUNTIME_SCOPED_ENV_VARS.codex;

  test.each([...SECRET_ENV_VARS])("%s is in exactly one list", (name) => {
    const count =
      Number(runtimeOnly.includes(name)) +
      Number(childAllowed.includes(name)) +
      Number(placeholder.includes(name)) +
      Number(mapped.includes(name)) +
      Number(codexScoped.includes(name));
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

describe("buildChildEnv broker routing", () => {
  const env = {
    PATH: "/bin",
    SHIPWRIGHT_TASK_STORE_URL: "https://ts.example.com/",
    SHIPWRIGHT_TASK_STORE_TOKEN: "real-ts",
    SHIPWRIGHT_API_URL: "https://admin.example.com",
    SHIPWRIGHT_AGENT_TOOLS_API_KEY: "real-tools",
    SHIPWRIGHT_CHAT_SERVICE_URL: "https://chat.example.com",
    SHIPWRIGHT_CHAT_SERVICE_TOKEN: "real-chat",
  };
  beforeEach(() => {
    resetChildEnvWarning();
    setChildEnvBrokerRouting(null);
  });
  afterEach(() => setChildEnvBrokerRouting(null));

  test("unrouted output is unchanged", () => {
    const before = buildChildEnv(env);
    setChildEnvBrokerRouting(null);
    expect(buildChildEnv(env)).toEqual(before);
    expect(before.SHIPWRIGHT_TASK_STORE_URL).toBe("https://ts.example.com/");
    expect(before.SHIPWRIGHT_TASK_STORE_TOKEN).toBe("real-ts");
  });

  test("routed vars get broker URLs and placeholder tokens; others untouched", () => {
    setChildEnvBrokerRouting({
      baseUrl: "http://127.0.0.1:3462",
      routes: [
        {
          name: "task-store",
          upstream: "https://ts.example.com",
          tokenVar: "SHIPWRIGHT_TASK_STORE_TOKEN",
        },
        {
          name: "admin",
          upstream: "https://admin.example.com/",
          tokenVar: "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
        },
      ],
    });
    const child = buildChildEnv(env);
    expect(child.SHIPWRIGHT_TASK_STORE_URL).toBe(
      "http://127.0.0.1:3462/task-store",
    );
    expect(child.SHIPWRIGHT_TASK_STORE_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect(child.SHIPWRIGHT_API_URL).toBe("http://127.0.0.1:3462/admin");
    expect(child.SHIPWRIGHT_AGENT_API_KEY).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect(child.SHIPWRIGHT_CHAT_SERVICE_URL).toBe("https://chat.example.com");
    expect(child.SHIPWRIGHT_CHAT_SERVICE_TOKEN).toBe("real-chat");
    expect(env.SHIPWRIGHT_TASK_STORE_TOKEN).toBe("real-ts");
  });

  test("a route whose upstream matches no URL var changes nothing", () => {
    setChildEnvBrokerRouting({
      baseUrl: "http://127.0.0.1:3462",
      routes: [
        {
          name: "x",
          upstream: "https://other.example.com",
          tokenVar: "GH_TOKEN",
        },
      ],
    });
    expect(buildChildEnv({ ...env, GH_TOKEN: "t" }).GH_TOKEN).toBe("t");
  });

  test("extra still wins over broker routing", () => {
    setChildEnvBrokerRouting({
      baseUrl: "http://127.0.0.1:3462",
      routes: [
        {
          name: "task-store",
          upstream: "https://ts.example.com",
          tokenVar: null,
        },
      ],
    });
    const child = buildChildEnv(env, { SHIPWRIGHT_TASK_STORE_URL: "x" });
    expect(child.SHIPWRIGHT_TASK_STORE_URL).toBe("x");
  });
});

describe("gh routing", () => {
  const env = {
    PATH: "/bin",
    GH_TOKEN: "real-pat",
    SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools",
  };
  beforeEach(() => {
    resetChildEnvWarning();
    setChildEnvGhRouting(null);
  });
  afterEach(() => setChildEnvGhRouting(null));

  test("unrouted child env keeps the gh vars unchanged", () => {
    const out = buildChildEnv(env);
    expect(out.GH_TOKEN).toBe("real-pat");
    expect(out.GH_CONFIG_DIR).toBeUndefined();
  });

  test("routed child env gets the config dir and only a placeholder token", () => {
    setChildEnvGhRouting({ configDir: "/data/gh-config" });
    const out = buildChildEnv(env);
    expect(out.GH_CONFIG_DIR).toBe("/data/gh-config");
    expect(out.GH_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect(JSON.stringify(out)).not.toContain("real-pat");
  });

  test("a per-run override of the placeholder still wins", () => {
    setChildEnvGhRouting({ configDir: "/c" });
    expect(
      buildChildEnv(env, { GH_TOKEN: "broker-managed:acme" }).GH_TOKEN,
    ).toBe("broker-managed:acme");
  });

  test("buildRuntimeGhEnv: unrouted leaves the env as it is", () => {
    expect(buildRuntimeGhEnv({ PATH: "/bin", GH_TOKEN: "x" }, "Acme")).toEqual({
      PATH: "/bin",
      GH_TOKEN: "x",
    });
  });

  test("buildRuntimeGhEnv: unrouted uses the PAT held outside the env", () => {
    setRuntimeGhPat(() => "held-pat");
    try {
      expect(buildRuntimeGhEnv({ PATH: "/bin" }, "Acme").GH_TOKEN).toBe(
        "held-pat",
      );
      // The held PAT wins over a stale env copy.
      expect(
        buildRuntimeGhEnv({ PATH: "/bin", GH_TOKEN: "old" }, "Acme").GH_TOKEN,
      ).toBe("held-pat");
    } finally {
      setRuntimeGhPat(null);
    }
  });

  test("buildRuntimeGhEnv: routed ignores the held PAT", () => {
    setRuntimeGhPat(() => "held-pat");
    setChildEnvGhRouting({ configDir: "/c" });
    try {
      expect(buildRuntimeGhEnv({ PATH: "/bin" }, "Acme").GH_TOKEN).toBe(
        "broker-managed:acme",
      );
    } finally {
      setRuntimeGhPat(null);
    }
  });

  test("buildRuntimeGhEnv: routed names the org in the placeholder, never process.env", () => {
    setChildEnvGhRouting({ configDir: "/c" });
    const out = buildRuntimeGhEnv(env, "Acme");
    expect(out.GH_CONFIG_DIR).toBe("/c");
    expect(out.GH_TOKEN).toBe("broker-managed:acme");
    expect(out.SHIPWRIGHT_GH_OWNER).toBeUndefined();
    expect(env.GH_TOKEN).toBe("real-pat");
  });
});

describe("routed PAT agent", () => {
  const env = {
    PATH: "/bin",
    GH_TOKEN: "real-pat",
    SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools",
  };
  beforeEach(() => {
    resetChildEnvWarning();
    setChildEnvGhRouting(null);
    setChildEnvPatHidden(false);
  });
  afterEach(() => {
    setChildEnvGhRouting(null);
    setChildEnvPatHidden(false);
  });

  test("the child env holds the placeholder, never the PAT", () => {
    setChildEnvPatHidden(true);
    const out = buildChildEnv(env);
    expect(out.GH_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect(JSON.stringify(out)).not.toContain("real-pat");
  });

  test("with gh routed too, it matches the App agent env", () => {
    setChildEnvGhRouting({ configDir: "/data/gh-config" });
    setChildEnvPatHidden(true);
    const out = buildChildEnv(env);
    expect(out.GH_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect(out.GH_CONFIG_DIR).toBe("/data/gh-config");
  });

  test("sets the placeholder when the PAT is held outside the runtime's env", () => {
    setChildEnvPatHidden(true);
    expect(buildChildEnv({ PATH: "/bin" }).GH_TOKEN).toBe(
      BROKER_PLACEHOLDER_TOKEN,
    );
  });

  test("a child env never reads the PAT held outside the runtime's env", () => {
    setRuntimeGhPat(() => "held-pat");
    try {
      expect(buildChildEnv({ PATH: "/bin" }).GH_TOKEN).toBeUndefined();
      setChildEnvPatHidden(true);
      expect(JSON.stringify(buildChildEnv({ PATH: "/bin" }))).not.toContain(
        "held-pat",
      );
    } finally {
      setRuntimeGhPat(null);
    }
  });

  test("an unhidden PAT is passed through as before", () => {
    expect(buildChildEnv(env).GH_TOKEN).toBe("real-pat");
  });
});

describe("routed child env holds no real token", () => {
  afterEach(() => setChildEnvBrokerRouting(null));

  test("routed credentials are placeholders and the admin token is gone", () => {
    setChildEnvBrokerRouting({
      baseUrl: "http://127.0.0.1:3462",
      routes: [
        {
          name: "task-store",
          upstream: "https://ts.example.com",
          tokenVar: "SHIPWRIGHT_TASK_STORE_TOKEN",
        },
        {
          name: "admin",
          upstream: "https://admin.example.com",
          tokenVar: "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
        },
      ],
    });
    const child = buildChildEnv({
      SHIPWRIGHT_TASK_STORE_URL: "https://ts.example.com",
      SHIPWRIGHT_TASK_STORE_TOKEN: "real-ts",
      SHIPWRIGHT_API_URL: "https://admin.example.com",
      SHIPWRIGHT_AGENT_TOOLS_API_KEY: "real-tools",
      SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "real-admin",
    });
    expect(child.SHIPWRIGHT_TASK_STORE_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect(child.SHIPWRIGHT_AGENT_API_KEY).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect(child.SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN).toBeUndefined();
    expect(Object.values(child).some((v) => v?.startsWith("real-"))).toBe(
      false,
    );
  });
});

describe("buildChildEnv runtime scoping", () => {
  const base = {
    ANTHROPIC_API_KEY: "a",
    CLAUDE_CODE_OAUTH_TOKEN: "o",
    ANTHROPIC_AUTH_TOKEN: "t",
    CODEX_API_KEY: "c",
    CODEX_HOME: "/home/.codex",
    PATH: "/bin",
  };

  test.each([["Codex"], [" codex "], ["CODEX"]])(
    "selector %p is normalized like resolveRuntime",
    (runtime) => {
      const child = buildChildEnv({
        ...base,
        SHIPWRIGHT_AGENT_RUNTIME: runtime,
      });
      expect(child.CODEX_API_KEY).toBe("c");
      expect(child.CODEX_HOME).toBe("/home/.codex");
      expect(child.ANTHROPIC_API_KEY).toBeUndefined();
    },
  );

  test("codex runtime keeps the Codex vars and drops the Anthropic keys", () => {
    const child = buildChildEnv({ ...base, SHIPWRIGHT_AGENT_RUNTIME: "codex" });
    expect(child.CODEX_API_KEY).toBe("c");
    expect(child.CODEX_HOME).toBe("/home/.codex");
    expect(child.ANTHROPIC_API_KEY).toBeUndefined();
    expect(child.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(child.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(child.PATH).toBe("/bin");
  });

  test.each([["claude"], [undefined], ["bogus"]])(
    "runtime %p never sees the Codex key or home",
    (runtime) => {
      const env: Record<string, string | undefined> = { ...base };
      if (runtime) env.SHIPWRIGHT_AGENT_RUNTIME = runtime;
      const child = buildChildEnv(env);
      expect(child.CODEX_API_KEY).toBeUndefined();
      expect(child.CODEX_HOME).toBeUndefined();
      expect(child.ANTHROPIC_API_KEY).toBe("a");
      expect(child.CLAUDE_CODE_OAUTH_TOKEN).toBe("o");
    },
  );

  test("CODEX_API_KEY is in exactly one child-env list (runtime-scoped)", () => {
    const lists = [
      RUNTIME_ONLY_ENV_VARS,
      CHILD_ALLOWED_SECRET_ENV_VARS,
      BROKER_PLACEHOLDER_ENV_VARS,
      MAPPED_ENV_VARS,
      RUNTIME_SCOPED_ENV_VARS.claude,
      RUNTIME_SCOPED_ENV_VARS.codex,
    ];
    expect(lists.filter((l) => l.includes("CODEX_API_KEY")).length).toBe(1);
    expect(RUNTIME_SCOPED_ENV_VARS.codex).toContain("CODEX_API_KEY");
  });
});

describe("routeEnvVarNameProblem", () => {
  test("accepts ordinary env var names", () => {
    for (const name of [
      "WIDGET_API_URL",
      "WIDGET_TOKEN",
      "_private",
      "widgetUrl2",
      "OPENAI_BASE_URL",
    ]) {
      expect(routeEnvVarNameProblem(name)).toBeNull();
    }
  });

  test("rejects names that are not env var names", () => {
    for (const name of [
      "",
      "1WIDGET",
      "WIDGET-URL",
      "WIDGET URL",
      "A=B",
      "WIDGET\n",
      "A".repeat(129),
    ]) {
      expect(routeEnvVarNameProblem(name)).toBe("syntax");
    }
  });

  test("rejects every name the runtime already manages", () => {
    for (const name of [
      ...SECRET_ENV_VARS,
      ...ADDITIONAL_SECRET_ENV_VARS,
      ...RUNTIME_ONLY_ENV_VARS,
      ...RUNTIME_SCOPED_ENV_VARS.claude,
      ...RUNTIME_SCOPED_ENV_VARS.codex,
      ...BROKER_PLACEHOLDER_ENV_VARS,
      ...MAPPED_ENV_VARS,
      ...BROKER_ROUTABLE_URL_VARS,
      ...RECORD_ONLY_CREDENTIAL_NAMES,
    ]) {
      expect(routeEnvVarNameProblem(name)).toBe("reserved");
    }
  });

  test("rejects platform and process-hijacking names, in any case", () => {
    for (const name of [
      "SHIPWRIGHT_WIDGET",
      "shipwright_widget",
      "GH_HOST",
      "GH_CONFIG_DIR",
      "GITHUB_TOKEN",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CONFIG_DIR",
      "CODEX_HOME",
      "GIT_CONFIG_COUNT",
      "GIT_SSH_COMMAND",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "NODE_OPTIONS",
      "BUN_OPTIONS",
      "NPM_CONFIG_REGISTRY",
      "XDG_CONFIG_HOME",
      "PATH",
      "Path",
      "HOME",
      "SHELL",
      "BASH_ENV",
      "TMPDIR",
      "PYTHONPATH",
      "HTTP_PROXY",
      "https_proxy",
      "ALL_PROXY",
      "NO_PROXY",
      "SSL_CERT_FILE",
      "CURL_CA_BUNDLE",
    ]) {
      expect(routeEnvVarNameProblem(name)).toBe("reserved");
    }
  });
});

describe("buildChildEnv route env vars", () => {
  const BASE = "http://127.0.0.1:3462";
  const env: Record<string, string> = {
    PATH: "/bin",
    SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools",
  };
  const route = (name: string, urlEnvVar?: string, tokenEnvVar?: string) => ({
    name,
    upstream: `https://${name}.example.com`,
    tokenVar: null,
    ...(urlEnvVar ? { urlEnvVar } : {}),
    ...(tokenEnvVar ? { tokenEnvVar } : {}),
  });
  const routed = (...routes: ReturnType<typeof route>[]) =>
    setChildEnvBrokerRouting({ baseUrl: `${BASE}/`, routes });

  beforeEach(() => resetChildEnvWarning());
  afterEach(() => setChildEnvBrokerRouting(null));

  test("sets the broker URL and the placeholder, never a real value", () => {
    routed(route("widgets", "WIDGET_URL", "WIDGET_TOKEN"));
    const child = buildChildEnv(env);
    expect(child.WIDGET_URL).toBe(`${BASE}/widgets`);
    expect(child.WIDGET_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect("WIDGET_URL" in env).toBe(false);
  });

  test("the token variable is optional", () => {
    routed(route("widgets", "WIDGET_URL"));
    const child = buildChildEnv(env);
    expect(child.WIDGET_URL).toBe(`${BASE}/widgets`);
    expect("WIDGET_TOKEN" in child).toBe(false);
  });

  test("clearing the routing or renaming a variable removes the old one", () => {
    routed(route("widgets", "WIDGET_URL", "WIDGET_TOKEN"));
    routed(route("widgets", "GADGET_URL"));
    const renamed = buildChildEnv(env);
    expect(renamed.GADGET_URL).toBe(`${BASE}/widgets`);
    expect("WIDGET_URL" in renamed).toBe(false);
    expect("WIDGET_TOKEN" in renamed).toBe(false);
    setChildEnvBrokerRouting(null);
    expect("GADGET_URL" in buildChildEnv(env)).toBe(false);
  });

  test("a hand-set variable wins, also when empty", () => {
    routed(route("widgets", "WIDGET_URL", "WIDGET_TOKEN"));
    const child = buildChildEnv({ ...env, WIDGET_TOKEN: "hand-set-value" });
    expect(child.WIDGET_URL).toBe(`${BASE}/widgets`);
    expect(child.WIDGET_TOKEN).toBe("hand-set-value");
    expect(buildChildEnv({ ...env, WIDGET_TOKEN: "" }).WIDGET_TOKEN).toBe("");
  });

  test("a hand-set URL variable also holds back the placeholder", () => {
    routed(route("widgets", "WIDGET_URL", "WIDGET_TOKEN"));
    const child = buildChildEnv({
      ...env,
      WIDGET_URL: "https://direct.example.com",
    });
    expect(child.WIDGET_URL).toBe("https://direct.example.com");
    expect("WIDGET_TOKEN" in child).toBe(false);
  });

  describe("with the operator's variable names installed", () => {
    const inherited = {
      ...env,
      WIDGET_URL: "https://image.example.com",
      WIDGET_TOKEN: "made-up-image-value",
    };
    let operator: Set<string>;

    beforeEach(() => {
      operator = new Set();
      setChildEnvOperatorVars(() => operator);
      routed(route("widgets", "WIDGET_URL", "WIDGET_TOKEN"));
    });
    afterEach(() => setChildEnvOperatorVars(null));

    test("replaces values inherited from the container", () => {
      const child = buildChildEnv(inherited);
      expect(child.WIDGET_URL).toBe(`${BASE}/widgets`);
      expect(child.WIDGET_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
      expect(inherited.WIDGET_URL).toBe("https://image.example.com");
    });

    test("replaces an inherited URL when no token is inherited", () => {
      const child = buildChildEnv({
        ...env,
        WIDGET_URL: "https://image.example.com",
      });
      expect(child.WIDGET_URL).toBe(`${BASE}/widgets`);
      expect(child.WIDGET_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    });

    test("sets both when neither is present", () => {
      const child = buildChildEnv(env);
      expect(child.WIDGET_URL).toBe(`${BASE}/widgets`);
      expect(child.WIDGET_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    });

    test("an operator-set URL wins and holds back the placeholder", () => {
      operator.add("WIDGET_URL");
      const child = buildChildEnv({
        ...env,
        WIDGET_URL: "https://direct.example.com",
      });
      expect(child.WIDGET_URL).toBe("https://direct.example.com");
      expect("WIDGET_TOKEN" in child).toBe(false);
    });

    test("an operator-set token wins, also when empty", () => {
      operator.add("WIDGET_TOKEN");
      const child = buildChildEnv({ ...inherited, WIDGET_TOKEN: "" });
      expect(child.WIDGET_URL).toBe(`${BASE}/widgets`);
      expect(child.WIDGET_TOKEN).toBe("");
    });

    test("reads the names on every call", () => {
      operator.add("WIDGET_URL");
      expect(buildChildEnv(inherited).WIDGET_URL).toBe(inherited.WIDGET_URL);
      operator.delete("WIDGET_URL");
      expect(buildChildEnv(inherited).WIDGET_URL).toBe(`${BASE}/widgets`);
    });

    test("a per-run override still wins", () => {
      const child = buildChildEnv(inherited, {
        WIDGET_URL: "https://run.example.com",
      });
      expect(child.WIDGET_URL).toBe("https://run.example.com");
    });
  });

  test("the first route to name a variable keeps it; the later one sets none", () => {
    routed(
      route("alpha", "WIDGET_URL", "WIDGET_TOKEN"),
      route("beta", "BETA_URL", "WIDGET_URL"),
      route("gamma", "WIDGET_TOKEN"),
    );
    const child = buildChildEnv(env);
    expect(child.WIDGET_URL).toBe(`${BASE}/alpha`);
    expect(child.WIDGET_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect("BETA_URL" in child).toBe(false);
  });

  test("never sets a reserved or malformed name an admin might send", () => {
    routed(
      route("alpha", "NODE_OPTIONS"),
      route("beta", "BETA_URL", "LD_PRELOAD"),
      route("gamma", "not a name"),
    );
    const child = buildChildEnv(env);
    expect("NODE_OPTIONS" in child).toBe(false);
    expect("BETA_URL" in child).toBe(false);
    expect("LD_PRELOAD" in child).toBe(false);
    expect("not a name" in child).toBe(false);
  });

  test("extra still wins", () => {
    routed(route("widgets", "WIDGET_URL"));
    expect(buildChildEnv(env, { WIDGET_URL: "x" }).WIDGET_URL).toBe("x");
  });

  test("the codex child gets the same variables", () => {
    routed(route("widgets", "WIDGET_URL", "WIDGET_TOKEN"));
    const child = buildChildEnv({
      ...env,
      SHIPWRIGHT_AGENT_RUNTIME: "codex",
    });
    expect(child.WIDGET_URL).toBe(`${BASE}/widgets`);
    expect(child.WIDGET_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
  });
});

describe("npm route variables", () => {
  const BASE = "http://127.0.0.1:3462";
  const HOST = "registry.private.example";
  const NPM = {
    name: "npm",
    upstream: `https://${HOST}/repo/`,
    scopes: ["@example-scope", "@other-scope"],
    credentialSource: "secret:EXAMPLE_REGISTRY_TOKEN",
  };
  const EXPECTED = {
    npm_config_registry: `${BASE}/npm`,
    "npm_config_@example-scope:registry": `${BASE}/npm`,
    "npm_config_@other-scope:registry": `${BASE}/npm`,
    npm_config_replace_registry_host: HOST,
    npm_config_allow_remote: "all",
    EXAMPLE_REGISTRY_TOKEN: BROKER_PLACEHOLDER_TOKEN,
  };
  const env = { PATH: "/bin", SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools" };

  const routed = (npm: Partial<typeof NPM> = {}) =>
    setChildEnvBrokerRouting({
      baseUrl: BASE,
      routes: [],
      npm: { ...NPM, ...npm },
    });

  /** The variables the npm route added to, or changed in, `parent`. */
  const changed = (parent: Record<string, string>) => {
    const child = buildChildEnv(parent);
    setChildEnvBrokerRouting(null);
    const without = buildChildEnv(parent);
    return Object.fromEntries(
      Object.entries(child).filter(([k, v]) => without[k] !== v),
    );
  };

  afterEach(() => {
    setChildEnvBrokerRouting(null);
    setChildEnvOperatorVars(null);
    resetChildEnvWarning();
  });

  test("sets the registry, scope registries, host replacement and token", () => {
    routed();
    expect(changed(env)).toEqual(EXPECTED);
  });

  test("leaves the env exactly as before without an npm route", () => {
    const parent = {
      ...env,
      npm_config_registry: "https://mirror.example",
      NPM_CONFIG_REPLACE_REGISTRY_HOST: "never",
      EXAMPLE_REGISTRY_TOKEN: "inherited",
    };
    const before = buildChildEnv(parent);
    setChildEnvBrokerRouting({ baseUrl: BASE, routes: [] });
    expect(buildChildEnv(parent)).toEqual(before);
  });

  test("replaces only the replacement host's name, never host:port", () => {
    routed({ upstream: `https://${HOST}:8443/repo` });
    expect(buildChildEnv(env).npm_config_replace_registry_host).toBe(HOST);
  });

  test("replaces inherited values in any spelling", () => {
    routed();
    setChildEnvOperatorVars(() => new Set());
    const child = buildChildEnv({
      ...env,
      npm_config_registry: "https://mirror.example",
      NPM_CONFIG_REGISTRY: "https://mirror.example",
      "npm_config_replace-registry-host": "never",
      "NPM_CONFIG_@EXAMPLE-SCOPE:REGISTRY": "https://mirror.example",
      NPM_CONFIG_ALLOW_REMOTE: "none",
      npm_config_cache: "/tmp/cache",
      EXAMPLE_REGISTRY_TOKEN: "inherited",
    });
    expect(child).toMatchObject(EXPECTED);
    for (const gone of [
      "NPM_CONFIG_REGISTRY",
      "npm_config_replace-registry-host",
      "NPM_CONFIG_@EXAMPLE-SCOPE:REGISTRY",
      "NPM_CONFIG_ALLOW_REMOTE",
    ]) {
      expect(gone in child).toBe(false);
    }
    expect(child.npm_config_cache).toBe("/tmp/cache");
  });

  test("keeps the operator's variable, in the operator's spelling", () => {
    routed();
    const operator = {
      "NPM_CONFIG_@example-scope:registry": "https://mine.example",
      npm_config_allow_remote: "",
      EXAMPLE_REGISTRY_TOKEN: "operator-value",
    };
    setChildEnvOperatorVars(() => new Set(Object.keys(operator)));
    const child = buildChildEnv({
      ...env,
      ...operator,
      "npm_config_@example-scope:registry": "https://inherited.example",
    });
    expect(child).toMatchObject(operator);
    expect("npm_config_@example-scope:registry" in child).toBe(false);
    expect(child.npm_config_registry).toBe(`${BASE}/npm`);
  });

  test("leaves host replacement alone when the operator set the registry", () => {
    routed();
    setChildEnvOperatorVars(() => new Set(["NPM_CONFIG_REGISTRY"]));
    const child = buildChildEnv({
      ...env,
      NPM_CONFIG_REGISTRY: "https://mine.example",
      npm_config_replace_registry_host: "never",
    });
    expect(child.NPM_CONFIG_REGISTRY).toBe("https://mine.example");
    expect("npm_config_registry" in child).toBe(false);
    expect(child.npm_config_replace_registry_host).toBe("never");
    expect("npm_config_allow_remote" in child).toBe(false);
  });

  test("treats every present value as the operator's by default", () => {
    routed();
    const child = buildChildEnv({ ...env, EXAMPLE_REGISTRY_TOKEN: "mine" });
    expect(child.EXAMPLE_REGISTRY_TOKEN).toBe("mine");
  });

  test("sets the conventional NODE_AUTH_TOKEN, but no other reserved name", () => {
    routed({ credentialSource: "secret:NODE_AUTH_TOKEN" });
    expect(buildChildEnv(env).NODE_AUTH_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    for (const name of ["NODE_OPTIONS", "GITHUB_TOKEN", "PATH", "not a name"]) {
      routed({ credentialSource: `secret:${name}` });
      expect(changed(env)).not.toHaveProperty([name]);
    }
  });

  test("sets no token variable for a literal route", () => {
    routed({ credentialSource: "literal" });
    const { EXAMPLE_REGISTRY_TOKEN: _, ...rest } = EXPECTED;
    expect(changed(env)).toEqual(rest);
  });

  test("leaves a name an http route claimed to that route", () => {
    setChildEnvBrokerRouting({
      baseUrl: BASE,
      routes: [
        {
          name: "widgets",
          upstream: "https://api.widgets.test",
          tokenVar: null,
          urlEnvVar: "EXAMPLE_REGISTRY_TOKEN",
        },
      ],
      npm: NPM,
    });
    expect(buildChildEnv(env).EXAMPLE_REGISTRY_TOKEN).toBe(`${BASE}/widgets`);
  });

  test("skips a scope npm cannot read from the env", () => {
    // npm turns every `_` of an env config key into `-`.
    expect(
      npmRouteEnvVars(
        BASE,
        { ...NPM, scopes: ["@under_score"] },
        new Set(),
      ).map((v) => v.name),
    ).not.toContain("npm_config_@under_score:registry");
  });

  test("sets nothing for an upstream that is not a URL", () => {
    expect(
      npmRouteEnvVars(BASE, { ...NPM, upstream: "nope" }, new Set()),
    ).toEqual([]);
  });
});
