import { afterEach, describe, expect, test } from "bun:test";
import {
  buildChildEnv,
  resetChildEnvWarning,
  setChildEnvBrokerRouting,
} from "@app-vitals/agent-lib/child-env";
import { RECORD_ONLY_CREDENTIAL_NAMES } from "@app-vitals/agent-lib/credential-source";
import { allSecretEnvVars } from "@app-vitals/agent-lib/secret-env-vars";
import {
  type ConnectionEnvInput,
  connectionEnvVars,
  renderEnvRowNote,
  unreadableEnvNames,
} from "./admin-ui-env-notes.ts";

/**
 * Names whose set value the runtime's child env filter does not hand on, found
 * by running the filter itself over a probe env.
 */
function namesTheChildCannotRead(runtime: "claude" | "codex"): string[] {
  const probe = [
    ...new Set([
      ...unreadableEnvNames({}),
      ...unreadableEnvNames({ SHIPWRIGHT_AGENT_RUNTIME: "codex" }),
      ...allSecretEnvVars(),
      ...RECORD_ONLY_CREDENTIAL_NAMES,
      "SENTRY_DSN",
      "CODEX_HOME",
      "ANTHROPIC_AUTH_TOKEN",
      "OPERATOR_DEFINED_VAR",
    ]),
  ];
  const env = Object.fromEntries(probe.map((n) => [n, `value-of-${n}`]));
  env.SHIPWRIGHT_AGENT_RUNTIME = runtime;
  const child = buildChildEnv(env);
  return probe.filter((n) => child[n] !== `value-of-${n}`).sort();
}

describe("unreadableEnvNames", () => {
  afterEach(() => resetChildEnvWarning());

  for (const runtime of ["claude", "codex"] as const) {
    test(`matches what the child env filter drops for a ${runtime} agent`, () => {
      expect(
        [...unreadableEnvNames({ SHIPWRIGHT_AGENT_RUNTIME: runtime })].sort(),
      ).toEqual(namesTheChildCannotRead(runtime));
    });
  }

  test("an unset runtime counts as claude", () => {
    expect(unreadableEnvNames({})).toContain("CODEX_API_KEY");
    expect(unreadableEnvNames({})).not.toContain("ANTHROPIC_API_KEY");
  });
});

describe("renderEnvRowNote", () => {
  test("notes a withheld name", () => {
    expect(renderEnvRowNote("SENTRY_DSN", new Set(["SENTRY_DSN"]))).toContain(
      "Not passed to the agent.",
    );
  });

  test("notes a brokered token", () => {
    expect(
      renderEnvRowNote("SHIPWRIGHT_TASK_STORE_TOKEN", new Set()),
    ).toContain("placeholder");
  });

  test("says nothing for a value the agent receives", () => {
    expect(renderEnvRowNote("OPERATOR_DEFINED_VAR", new Set())).toBe("");
  });
});

const ROUTES: ConnectionEnvInput["routes"] = [
  {
    name: "widgets",
    kind: "http",
    credentialSource: "literal",
    urlEnvVar: "WIDGETS_URL",
    tokenEnvVar: "WIDGETS_TOKEN",
  },
  {
    name: "gadgets",
    kind: "http",
    credentialSource: "literal",
    urlEnvVar: "GADGETS_URL",
    tokenEnvVar: "GADGETS_TOKEN",
  },
  // Loses WIDGETS_URL to the route whose name sorts first.
  {
    name: "zed",
    kind: "http",
    credentialSource: "literal",
    urlEnvVar: "WIDGETS_URL",
  },
];

describe("connectionEnvVars", () => {
  afterEach(() => {
    setChildEnvBrokerRouting(null);
    resetChildEnvWarning();
  });

  for (const supplied of [
    [],
    ["WIDGETS_URL"],
    ["GADGETS_TOKEN"],
  ] as string[][]) {
    test(`lists what the child env filter sets with [${supplied}] supplied`, () => {
      const operator = Object.fromEntries(supplied.map((n) => [n, "mine"]));
      setChildEnvBrokerRouting({
        baseUrl: "http://broker.test",
        routes: [...ROUTES]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((r) => ({ ...r, upstream: "https://x.test", tokenVar: null })),
      });
      const child = buildChildEnv({ ...operator });
      const set = Object.keys(child)
        .filter((n) => child[n] !== operator[n])
        .sort();
      const listed = connectionEnvVars({
        routes: ROUTES,
        suppliedNames: new Set(supplied),
        hasGithubApp: false,
        hasGithubPat: false,
      });
      expect(listed.map((v) => v.name).sort()).toEqual(set);
      for (const v of listed) {
        expect(child[v.name]).toBe(
          v.placeholder.replace("<broker address>", "http://broker.test"),
        );
      }
    });
  }

  test("skips disabled, legacy, non-http and reserved routes", () => {
    const base = { kind: "http", credentialSource: "literal" };
    expect(
      connectionEnvVars({
        routes: [
          { ...base, name: "a", enabled: false, urlEnvVar: "A_URL" },
          { ...base, name: "b", kind: "git", urlEnvVar: "B_URL" },
          {
            ...base,
            name: "c",
            credentialSource: "agent-env:C",
            urlEnvVar: "C_URL",
          },
          { ...base, name: "d", urlEnvVar: "NODE_OPTIONS" },
        ],
        suppliedNames: new Set(),
        hasGithubApp: false,
        hasGithubPat: false,
      }),
    ).toEqual([]);
  });

  test("lists GH_TOKEN for an App with a gh route or a PAT with a git route", () => {
    const names = (kind: string, app: boolean, pat: boolean) =>
      connectionEnvVars({
        routes: [{ name: kind, kind, credentialSource: "github-app" }],
        suppliedNames: new Set(),
        hasGithubApp: app,
        hasGithubPat: pat,
      }).map((v) => v.name);
    expect(names("gh", true, false)).toEqual(["GH_TOKEN"]);
    expect(names("git", false, true)).toEqual(["GH_TOKEN"]);
    expect(names("git", true, false)).toEqual([]);
    expect(names("gh", false, false)).toEqual([]);
  });
});

describe("connectionEnvVars npm route", () => {
  afterEach(() => {
    setChildEnvBrokerRouting(null);
    resetChildEnvWarning();
  });

  const NPM = {
    name: "npm",
    kind: "npm",
    credentialSource: "secret:EXAMPLE_REGISTRY_TOKEN",
    upstream: "https://registry.private.example/repo/",
    scopes: ["@example-scope"],
  };

  for (const supplied of [
    [],
    ["EXAMPLE_REGISTRY_TOKEN"],
    ["NPM_CONFIG_REGISTRY"],
  ] as string[][]) {
    test(`lists what the child env filter sets with [${supplied}] supplied`, () => {
      const operator = Object.fromEntries(supplied.map((n) => [n, "mine"]));
      setChildEnvBrokerRouting({
        baseUrl: "http://broker.test",
        routes: [],
        npm: NPM,
      });
      const child = buildChildEnv({ ...operator });
      const listed = connectionEnvVars({
        routes: [NPM],
        suppliedNames: new Set(supplied),
        hasGithubApp: false,
        hasGithubPat: false,
      });
      expect(listed.map((v) => v.name).sort()).toEqual(
        Object.keys(child)
          .filter((n) => child[n] !== operator[n])
          .sort(),
      );
      for (const v of listed) {
        expect(child[v.name]).toBe(
          v.placeholder.replace("<broker address>", "http://broker.test"),
        );
        expect(v.source).toBe("Route npm");
      }
    });
  }

  test("lists nothing for a disabled or legacy npm route", () => {
    expect(
      connectionEnvVars({
        routes: [
          { ...NPM, enabled: false },
          { ...NPM, name: "old", credentialSource: "agent-env:X" },
        ],
        suppliedNames: new Set(),
        hasGithubApp: false,
        hasGithubPat: false,
      }),
    ).toEqual([]);
  });
});
