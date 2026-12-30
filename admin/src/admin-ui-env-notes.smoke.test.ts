/**
 * admin/src/admin-ui-env-notes.smoke.test.ts
 * The Environment tab's per-row notes and "Set by connections" list, with and
 * without credential routes. In-process, no DB.
 */

import { describe, expect, it } from "bun:test";
import { RECORD_ONLY_CREDENTIAL_NAMES } from "@app-vitals/agent-lib/credential-source";
import {
  AGENT_ID,
  makeFakeRuntimeCredentials,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { ANTHROPIC_CREDENTIAL_KEYS } from "./anthropic-credential-guard.ts";
import { composeConfigEnv } from "./config-env.ts";

const REAL_VALUE = "real-value-never-shown";

const ROUTE = {
  id: "route-1",
  agentId: AGENT_ID,
  name: "widgets",
  kind: "http",
  upstream: "https://api.example.com",
  credentialSource: "literal",
  hasLiteral: true,
  policy: { methods: ["GET"], paths: ["/**"] },
  enabled: true,
  urlEnvVar: "WIDGETS_URL",
  tokenEnvVar: "WIDGETS_TOKEN",
  createdAt: new Date("2024-01-01"),
  updatedAt: new Date("2024-01-01"),
};

interface PageSetup {
  routes?: unknown[];
  env?: Record<string, string>;
  /** Fields of the agent row. */
  agent?: Record<string, unknown>;
  anthropicFederationEnabled?: boolean;
  exposedSecrets?: string[];
  runtimeCredentialNames?: string[];
  /** The agent has a primary GitHub App. */
  githubApp?: boolean;
}

async function environmentPage(setup: PageSetup = {}): Promise<string> {
  const env = setup.env ?? {
    SENTRY_DSN: REAL_VALUE,
    OPERATOR_DEFINED_VAR: REAL_VALUE,
  };
  const base = makeMockDeps();
  const row = await base.agentService.getDetail(AGENT_ID);
  const app = createAdminUIApp(
    makeMockDeps({
      agentService: {
        ...base.agentService,
        getDetail: async () => ({ ...row, ...setup.agent }),
      } as never,
      agentEnvService: {
        ...base.agentEnvService,
        getByAgentId: async () => ({ env, secretKeys: [] }),
      } as never,
      agentCredentialRouteService: {
        list: async () => setup.routes ?? [],
      } as never,
      agentRuntimeCredentialService: makeFakeRuntimeCredentials(
        setup.runtimeCredentialNames,
      ),
      ...(setup.githubApp
        ? {
            agentGitHubAppService: {
              getPrimary: async () => ({
                appId: "1",
                slug: null,
                clientId: null,
                installationId: null,
              }),
            } as never,
          }
        : {}),
      agentSecretStore: {
        listEffectiveSecrets: async () =>
          (setup.exposedSecrets ?? []).map((name) => ({
            name,
            source: "agent",
            via: "agent",
            delivery: "exposed",
          })),
        listAccountSecrets: async () => [],
      } as never,
      anthropicFederationEnabled: setup.anthropicFederationEnabled,
    }),
  );
  const res = await app.request(`/admin/agents/${AGENT_ID}/environment`, {
    headers: { Cookie: `admin_session=${await makeSessionCookie()}` },
  });
  expect(res.status).toBe(200);
  return res.text();
}

function namesIn(html: string, attribute: string): string[] {
  return [...html.matchAll(new RegExp(`${attribute}="([^"]+)"`, "g"))]
    .map((m) => m[1] as string)
    .sort();
}

function noteText(html: string, name: string): string | undefined {
  return html.match(new RegExp(`data-env-note="${name}"[^>]*>([^<]*)<`))?.[1];
}

function connectionCard(html: string): string {
  const start = html.indexOf('id="connection-env-vars"');
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</table>", start));
}

describe("environment tab variable notes", () => {
  it("notes the row the agent does not receive, with no warning block", async () => {
    const html = await environmentPage();
    expect(html).toContain('data-env-note="SENTRY_DSN"');
    expect(html).not.toContain('data-env-note="OPERATOR_DEFINED_VAR"');
    expect(html).not.toContain('id="env-visibility-notice"');
  });

  it("says a leftover record-only variable is not passed on", async () => {
    const env = Object.fromEntries(
      [...RECORD_ONLY_CREDENTIAL_NAMES, "SHIPWRIGHT_TASK_STORE_TOKEN"].map(
        (n) => [n, REAL_VALUE],
      ),
    );
    const html = await environmentPage({ env });
    for (const name of RECORD_ONLY_CREDENTIAL_NAMES) {
      expect(noteText(html, name)).toBe("Not passed to the agent.");
    }
    expect(noteText(html, "SHIPWRIGHT_TASK_STORE_TOKEN")).toContain(
      "placeholder",
    );
  });

  it("says when no connection sets a variable", async () => {
    const card = connectionCard(await environmentPage());
    expect(card).toContain("No connection sets a variable.");
  });

  it("lists a route's variables with placeholder and source", async () => {
    const html = await environmentPage({ routes: [ROUTE] });
    const card = connectionCard(html);
    expect(card).toContain('data-connection-env="WIDGETS_URL"');
    expect(card).toContain("&lt;broker address&gt;/widgets");
    expect(card).toContain('data-connection-env="WIDGETS_TOKEN"');
    expect(card).toContain("broker-managed");
    expect(card).toContain("Route widgets");
    expect(card).not.toContain("<form");
    expect(html).not.toContain(REAL_VALUE);
  });

  it.each([
    ["variable", { env: { WIDGETS_URL: REAL_VALUE } }],
    ["exposed secret", { exposedSecrets: ["WIDGETS_URL"] }],
  ])("leaves out a route whose URL is supplied as: %s", async (_, setup) => {
    const card = connectionCard(
      await environmentPage({ ...setup, routes: [ROUTE] }),
    );
    expect(namesIn(card, "data-connection-env")).toEqual([]);
  });

  it.each([
    ["variable", { env: { WIDGETS_TOKEN: REAL_VALUE } }],
    ["exposed secret", { exposedSecrets: ["WIDGETS_TOKEN"] }],
  ])("leaves out only a token supplied as: %s", async (_, setup) => {
    const card = connectionCard(
      await environmentPage({ ...setup, routes: [ROUTE] }),
    );
    expect(namesIn(card, "data-connection-env")).toEqual(["WIDGETS_URL"]);
  });

  const githubTokenRows = async (kind: string, setup: PageSetup) =>
    namesIn(
      connectionCard(
        await environmentPage({
          ...setup,
          routes: [
            {
              ...ROUTE,
              name: kind,
              kind,
              urlEnvVar: undefined,
              tokenEnvVar: undefined,
            },
          ],
        }),
      ),
      "data-connection-env",
    );

  it("lists GH_TOKEN for a git route only with a stored token", async () => {
    expect(
      await githubTokenRows("git", { runtimeCredentialNames: ["GH_TOKEN"] }),
    ).toEqual(["GH_TOKEN"]);
    expect(await githubTokenRows("git", {})).toEqual([]);
  });

  it("lists GH_TOKEN for a GitHub App only with a gh route", async () => {
    expect(await githubTokenRows("gh", { githubApp: true })).toEqual([
      "GH_TOKEN",
    ]);
    expect(await githubTokenRows("git", { githubApp: true })).toEqual([]);
  });
});

describe("environment tab notes for model sign-in variables", () => {
  const CLAUDE_ENV = {
    ANTHROPIC_API_KEY: REAL_VALUE,
    ANTHROPIC_AUTH_TOKEN: REAL_VALUE,
    ANTHROPIC_BASE_URL: REAL_VALUE,
    CLAUDE_CODE_OAUTH_TOKEN: REAL_VALUE,
    OPERATOR_DEFINED_VAR: REAL_VALUE,
  };
  const ALL_CLAUDE = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ];
  const NOT_API_KEY = ALL_CLAUDE.filter((n) => n !== "ANTHROPIC_API_KEY");
  const RULE = { anthropicFederationRuleId: "rule-made-up" };

  const cases: Array<[string, Omit<PageSetup, "env">, string[]]> = [
    ["no method", {}, []],
    [
      "a method with a pasted value",
      { agent: { modelSignIn: "claude_api_key" } },
      NOT_API_KEY,
    ],
    [
      "a picked account secret",
      { agent: { modelSignIn: "claude_api_key", modelSignInSecret: "TEAM" } },
      ALL_CLAUDE,
    ],
    [
      "a method for another runtime",
      { agent: { modelSignIn: "codex_api_key", modelSignInSecret: "TEAM" } },
      [],
    ],
    [
      "workload identity with federation off",
      { agent: { modelSignIn: "workload_identity" } },
      [],
    ],
    [
      "workload identity with the agent's own rule and federation off",
      { agent: { modelSignIn: "workload_identity", ...RULE } },
      ALL_CLAUDE,
    ],
    [
      "a Claude method with the agent's own rule and federation off",
      { agent: { modelSignIn: "claude_api_key", ...RULE } },
      NOT_API_KEY,
    ],
    [
      "a federated agent with no method",
      { anthropicFederationEnabled: true },
      [...ANTHROPIC_CREDENTIAL_KEYS].filter((n) => n in CLAUDE_ENV).sort(),
    ],
  ];

  it.each(cases)("notes what delivery strips: %s", async (_, setup, noted) => {
    const html = await environmentPage({ ...setup, env: CLAUDE_ENV });
    expect(namesIn(html, "data-env-note")).toEqual(noted);

    // The same names the config bundle leaves out or replaces.
    const { env } = await composeConfigEnv({
      agentId: AGENT_ID,
      env: CLAUDE_ENV,
      agent: { selfHosted: false, ...setup.agent },
      anthropicFederationEnabled: setup.anthropicFederationEnabled,
      quiet: true,
    });
    const undelivered = Object.keys(CLAUDE_ENV).filter((n) => !(n in env));
    expect(undelivered.sort()).toEqual(noted);
  });

  const CODEX_ENV = {
    ...CLAUDE_ENV,
    CODEX_API_KEY: REAL_VALUE,
    SHIPWRIGHT_AGENT_RUNTIME: "codex",
  };
  // The child env filter drops these for a Codex agent, whatever the method.
  const CLAUDE_ONLY = ALL_CLAUDE.filter((n) => n !== "ANTHROPIC_BASE_URL");

  const codexCases: Array<[string, Omit<PageSetup, "env">, string[]]> = [
    ["no method", {}, CLAUDE_ONLY],
    [
      "a pasted Codex key",
      { agent: { modelSignIn: "codex_api_key" } },
      ALL_CLAUDE,
    ],
    [
      "a picked account secret",
      { agent: { modelSignIn: "codex_api_key", modelSignInSecret: "TEAM" } },
      [...ALL_CLAUDE, "CODEX_API_KEY"],
    ],
  ];

  it.each(codexCases)(
    "follows the Codex runtime: %s",
    async (_, setup, noted) => {
      const html = await environmentPage({ ...setup, env: CODEX_ENV });
      expect(namesIn(html, "data-env-note")).toEqual(noted);
    },
  );
});
