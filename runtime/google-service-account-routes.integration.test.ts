/**
 * runtime/google-service-account-routes.integration.test.ts
 * A Google service account credential route, end to end: saved through the
 * real admin API on a real database, resolved by the real broker child code
 * and used by a spawned process that knows only the route's two variables.
 * The Google token endpoints and the upstream are injected. Shows that a fresh
 * token is sent and replaced before it expires, that method and path rules
 * apply, and that no token reaches the agent's env, output or any log.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  spyOn,
} from "bun:test";
import {
  buildChildEnv,
  setChildEnvBrokerRouting,
} from "@app-vitals/agent-lib/child-env";
import type { Hono } from "hono";
import {
  type FakeGoogleTokenEndpoints,
  fakeGoogleTokenEndpoints,
  fakeGoogleTokenService,
  GOOGLE_PLATFORM_TOKEN,
  GOOGLE_READER,
  type MovableClock,
  movableClock,
} from "../admin/src/google-service-account.fixtures.ts";
import { createAdminPrismaClient } from "../admin/src/prisma-client.ts";
import {
  createSecretDeliveryHarness,
  type SecretDeliveryHarness,
} from "../admin/src/test-support/secret-delivery-harness.ts";
import { startBroker } from "./credential-broker-child.ts";
import { refreshChildEnvRouting } from "./credential-broker-routes.ts";
import type { RunningHardenedService } from "./hardened-child.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const API_URL = "http://admin.gauge.test";
const MINUTE = 60_000;
const TOKEN_PREFIX = "made-up-google-token-";

describeOrSkip("Google service account route through the broker", () => {
  let prisma: ReturnType<typeof createAdminPrismaClient>;
  let h: SecretDeliveryHarness;
  let clock: MovableClock;
  let google: FakeGoogleTokenEndpoints;
  let app: Hono;
  let broker: RunningHardenedService;
  let sent: Array<{ method: string; url: string; authorization: string }>;
  let logs: string[];
  let consoles: Mock<(...args: unknown[]) => void>[];

  /** The admin API for its own host; anything else is the upstream. */
  const brokerFetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.origin === API_URL) return app.request(url.pathname, init);
    const authorization = new Headers(init.headers).get("authorization") ?? "";
    sent.push({ method: init.method ?? "GET", url: url.href, authorization });
    // An upstream that echoes the credential back.
    return new Response(`entries for ${authorization}`, {
      headers: { "x-echo": authorization },
    });
  }) as unknown as typeof fetch;

  beforeEach(async () => {
    logs = [];
    sent = [];
    consoles = (["log", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      }),
    );
    prisma = createAdminPrismaClient(TEST_DB as string);
    h = await createSecretDeliveryHarness(prisma);
    clock = movableClock("2026-01-01T00:00:00Z");
    google = fakeGoogleTokenEndpoints(clock);
    app = h.appWith({ googleTokens: fakeGoogleTokenService(clock, google) });
    const created = await h.request(
      "admin",
      "POST",
      `/agents/${h.agentId}/credential-routes`,
      {
        name: "logs",
        kind: "http",
        upstream: "https://logging.googleapis.com",
        credentialSource: `google-service-account:${GOOGLE_READER}`,
        policy: {
          methods: ["GET"],
          paths: ["/v2/projects/**"],
          rules: [{ method: "POST", path: "/v2/entries:list" }],
        },
        urlEnvVar: "GAUGE_LOGS_URL",
        tokenEnvVar: "GAUGE_LOGS_TOKEN",
      },
      app,
    );
    expect(created.status).toBe(201);
    broker = await startBroker(
      {
        apiUrl: API_URL,
        agentId: h.agentId,
        apiKey: h.runtimeToken,
        port: 0,
      },
      {
        fetch: brokerFetch,
        log: (m) => logs.push(m),
        write: (line) => logs.push(line),
      },
    );
  });

  afterEach(async () => {
    setChildEnvBrokerRouting(null);
    await broker.close();
    await h.cleanup();
    await prisma.$disconnect();
    for (const c of consoles) c.mockRestore();
  });

  const call = (method: string, path: string) =>
    fetch(`http://127.0.0.1:${broker.port}/logs${path}`, {
      method,
      headers: { Authorization: "Bearer broker-managed" },
      ...(method === "GET" ? {} : { body: "{}" }),
    });

  async function childEnv(): Promise<Record<string, string | undefined>> {
    await refreshChildEnvRouting({
      apiUrl: API_URL,
      agentId: h.agentId,
      apiKey: h.runtimeToken,
      fetch: brokerFetch,
      port: broker.port,
      apply: setChildEnvBrokerRouting,
    });
    return buildChildEnv({ SHIPWRIGHT_AGENT_TOOLS_API_KEY: "t" });
  }

  it("sends a fresh token and a new one before the first expires", async () => {
    await call("GET", "/v2/projects/p1/logs");
    // Each config tick refreshes the broker; 51 minutes in, the token has
    // nine minutes left and is replaced.
    clock.advance(51 * MINUTE);
    await broker.refresh();
    await call("GET", "/v2/projects/p1/logs");
    expect(sent.map((s) => s.authorization)).toEqual([
      `Bearer ${TOKEN_PREFIX}1`,
      `Bearer ${TOKEN_PREFIX}2`,
    ]);
  });

  it("allows the one POST read endpoint and refuses other calls", async () => {
    expect((await call("POST", "/v2/entries:list")).status).toBe(200);
    expect((await call("GET", "/v2/projects/p1/logs")).status).toBe(200);
    for (const [method, path] of [
      ["GET", "/v2/entries:list"],
      ["POST", "/v2/entries:write"],
      ["POST", "/v2/projects/p1/logs"],
      ["DELETE", "/v2/projects/p1/logs/l1"],
      ["GET", "/v2/projects/../entries"],
      ["POST", "/v2/entries:list/more"],
    ] as const) {
      expect((await call(method, path)).status).toBe(403);
    }
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      "POST https://logging.googleapis.com/v2/entries:list",
      "GET https://logging.googleapis.com/v2/projects/p1/logs",
    ]);
  });

  it("keeps every token out of the agent's env, its responses and the logs", async () => {
    const env = await childEnv();
    expect(env.GAUGE_LOGS_URL).toBe(`http://127.0.0.1:${broker.port}/logs`);
    expect(env.GAUGE_LOGS_TOKEN).toBe("broker-managed");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        "const r = await fetch(process.env.GAUGE_LOGS_URL + '/v2/entries:list', { method: 'POST', body: '{}' }); process.stdout.write(JSON.stringify([process.env, await r.text(), [...r.headers]]))",
      ],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    const output = await new Response(child.stdout).text();
    // The call worked, with the real token.
    expect(sent[0]?.authorization).toBe(`Bearer ${TOKEN_PREFIX}1`);
    expect(output).toContain("entries for Bearer [REDACTED]");

    // What the model's own token can read.
    const base = `/agents/${h.agentId}/credential-routes`;
    const listed = await h.request("tools", "GET", base, undefined, app);
    expect(listed.status).toBe(200);
    const minted = google.calls.length;
    const refused = await h.request(
      "tools",
      "GET",
      `${base}/resolved`,
      undefined,
      app,
    );
    expect(refused.status).toBe(403);
    expect(google.calls).toHaveLength(minted);

    // Failures log too: a refused mint and a denied call.
    google.respondWith(() => new Response("denied", { status: 403 }));
    clock.advance(61 * MINUTE);
    await broker.refresh();
    expect((await call("GET", "/v2/projects/p1/logs")).status).toBe(503);
    await call("DELETE", "/v2/projects/p1");

    expect(logs.length).toBeGreaterThan(0);
    const seen = [
      JSON.stringify(env),
      output,
      await listed.text(),
      await refused.text(),
      ...logs,
    ].join("\n");
    expect(seen).not.toContain(TOKEN_PREFIX);
    expect(seen).not.toContain(GOOGLE_PLATFORM_TOKEN);
  });
});
