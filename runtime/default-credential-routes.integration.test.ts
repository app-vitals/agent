/**
 * runtime/default-credential-routes.integration.test.ts
 * The default route group applied to an agent and served by the real
 * credential broker handler against fake upstreams (no DB: the routes are
 * fed through the same validator and resolved shape the broker reads).
 */

import { describe, expect, it } from "bun:test";
import { platformCredentialSource } from "@app-vitals/agent-lib/credential-source";
import { validateCredentialRouteInput } from "../admin/src/agent-credential-routes.ts";
import {
  buildDefaultCredentialRoutes,
  type DefaultCredentialRoutesOptions,
} from "../admin/src/default-credential-routes.ts";
import {
  type BrokerRoute,
  createCredentialBrokerHandler,
} from "./credential-broker.ts";
import { pickBrokerRuntimeEnv } from "./credential-broker-protocol.ts";
import {
  type ResolvedCredentialRoute,
  toBrokerRoutes,
} from "./credential-broker-routes.ts";

const AGENT = "agent-abc123";
const HOST = "127.0.0.1:3462";
const SECRETS: Record<string, string> = {
  SHIPWRIGHT_TASK_STORE_TOKEN: "ts-secret-value-1",
  SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-secret-value-2",
  SHIPWRIGHT_CHAT_SERVICE_TOKEN: "chat-secret-value-3",
};
// Production shape: admin's env bundle holds only the tools key; the
// task-store and chat tokens live in the runtime's own env.
const ENV_BUNDLE: Record<string, string> = {
  SHIPWRIGHT_AGENT_TOOLS_API_KEY: SECRETS.SHIPWRIGHT_AGENT_TOOLS_API_KEY ?? "",
};
const RUNTIME_ENV: Record<string, string> = {
  SHIPWRIGHT_TASK_STORE_TOKEN: SECRETS.SHIPWRIGHT_TASK_STORE_TOKEN ?? "",
  SHIPWRIGHT_CHAT_SERVICE_TOKEN: SECRETS.SHIPWRIGHT_CHAT_SERVICE_TOKEN ?? "",
  SHIPWRIGHT_AGENT_API_KEY: "runtime-agent-key-never-supplied",
};
const URLS: Omit<DefaultCredentialRoutesOptions, "agentId"> = {
  taskStoreUrl: "https://tasks.upstream.test",
  adminUrl: "https://admin.upstream.test",
  chatUrl: "https://chat.upstream.test",
};

async function setup() {
  // Validate and resolve the templates like the service does.
  const resolved: ResolvedCredentialRoute[] = [];
  for (const input of buildDefaultCredentialRoutes({
    ...URLS,
    agentId: AGENT,
  })) {
    const v = validateCredentialRouteInput(input, {
      allowPlatform: true,
    });
    const name = (v.sourceRef ?? "") as string;
    const key = platformCredentialSource(name)?.tokenVar ?? "";
    resolved.push({
      id: v.name,
      name: v.name,
      kind: "http",
      upstream: v.upstream,
      policy: v.policy,
      credential: {
        source: `platform:${name}`,
        value: ENV_BUNDLE[key] ?? null,
      },
    });
  }
  const stored: BrokerRoute[] = toBrokerRoutes(
    resolved,
    pickBrokerRuntimeEnv(RUNTIME_ENV),
  );
  const seen: Array<{ url: string; method: string; auth: string | null }> = [];
  const handler = createCredentialBrokerHandler({
    routes: () => stored,
    allowedHosts: () => [HOST],
    write: () => {},
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seen.push({
        url: req.url,
        method: req.method,
        auth: req.headers.get("authorization"),
      });
      return Response.json({ ok: true });
    }) as typeof fetch,
  });
  const call = (method: string, path: string) =>
    handler(
      new Request(`http://${HOST}${path}`, {
        method,
        headers: { host: HOST, authorization: "Bearer placeholder" },
        ...(method === "GET" ? {} : { body: "{}" }),
      }),
    );
  return { seen, call, stored };
}

describe("default credential routes through the broker", () => {
  it("applies all three routes", async () => {
    const { stored } = await setup();
    expect(stored.map((r) => r.name)).toEqual(["task-store", "admin", "chat"]);
    expect(stored.every((r) => r.credential)).toBe(true);
  });

  it("forwards task-store skill calls with the injected token", async () => {
    const { seen, call } = await setup();
    expect((await call("GET", "/task-store/tasks?ready=true")).status).toBe(
      200,
    );
    expect((await call("POST", "/task-store/tasks/t-1/claim")).status).toBe(
      200,
    );
    expect((await call("POST", "/task-store/prs/claim")).status).toBe(200);
    expect(
      (await call("GET", "/task-store/sessions?state=waiting")).status,
    ).toBe(200);
    expect(seen.map((s) => s.url)).toEqual([
      "https://tasks.upstream.test/tasks?ready=true",
      "https://tasks.upstream.test/tasks/t-1/claim",
      "https://tasks.upstream.test/prs/claim",
      "https://tasks.upstream.test/sessions?state=waiting",
    ]);
    for (const s of seen) {
      expect(s.auth).toBe(`Bearer ${SECRETS.SHIPWRIGHT_TASK_STORE_TOKEN}`);
    }
  });

  it("forwards the review-pass calls and denies PUT elsewhere", async () => {
    const { seen, call } = await setup();
    const key = "/task-store/prs/p1/review-passes";
    expect((await call("POST", key)).status).toBe(200);
    expect(
      (await call("PUT", `${key}/commit%3Aabc/github-review-id`)).status,
    ).toBe(200);
    expect((await call("PATCH", "/task-store/documents/d1")).status).toBe(200);
    expect((await call("POST", "/task-store/tasks/t-1/complete")).status).toBe(
      200,
    );
    expect(seen.map((s) => [s.method, s.url])).toEqual([
      ["POST", "https://tasks.upstream.test/prs/p1/review-passes"],
      [
        "PUT",
        "https://tasks.upstream.test/prs/p1/review-passes/commit%3Aabc/github-review-id",
      ],
      ["PATCH", "https://tasks.upstream.test/documents/d1"],
      ["POST", "https://tasks.upstream.test/tasks/t-1/complete"],
    ]);
    for (const s of seen) {
      expect(s.auth).toBe(`Bearer ${SECRETS.SHIPWRIGHT_TASK_STORE_TOKEN}`);
    }
    seen.length = 0;
    expect((await call("PUT", "/task-store/tasks/t-1")).status).toBe(403);
    expect((await call("DELETE", "/task-store/sessions/s1/lock")).status).toBe(
      403,
    );
    expect(seen).toHaveLength(0);
  });

  it("forwards admin config, cron and ask calls; denies tokens and env writes", async () => {
    const { seen, call } = await setup();
    const base = `/admin/agents/${AGENT}`;
    expect((await call("GET", `${base}/config`)).status).toBe(200);
    expect((await call("GET", `${base}/crons`)).status).toBe(200);
    expect((await call("POST", `${base}/crons/c1/runs`)).status).toBe(200);
    expect((await call("POST", `${base}/ask`)).status).toBe(200);
    expect(seen).toHaveLength(4);
    expect(seen[0]?.url).toBe(
      `https://admin.upstream.test/agents/${AGENT}/config`,
    );
    for (const s of seen) {
      expect(s.auth).toBe(`Bearer ${SECRETS.SHIPWRIGHT_AGENT_TOOLS_API_KEY}`);
    }

    seen.length = 0;
    for (const [m, p] of [
      ["POST", `${base}/tokens`],
      ["GET", `${base}/tokens`],
      ["POST", `${base}/envs`],
      ["PATCH", `${base}/envs`],
      ["DELETE", `${base}/envs/FOO`],
      ["POST", `${base}/credential-routes`],
      ["POST", `${base}/chat-credentials`],
      ["GET", "/admin/agents/other-agent/config"],
    ] as const) {
      expect((await call(m, p)).status).toBe(403);
    }
    expect(seen).toHaveLength(0);
  });

  it("forwards chat calls and denies chat token minting", async () => {
    const { seen, call } = await setup();
    expect((await call("GET", "/chat/threads")).status).toBe(200);
    expect(
      (await call("POST", "/chat/threads/t1/messages/m1/reply")).status,
    ).toBe(200);
    expect(seen[0]?.auth).toBe(
      `Bearer ${SECRETS.SHIPWRIGHT_CHAT_SERVICE_TOKEN}`,
    );
    expect((await call("POST", "/chat/tokens")).status).toBe(403);
    expect((await call("POST", "/task-store/tokens")).status).toBe(403);
  });
});
