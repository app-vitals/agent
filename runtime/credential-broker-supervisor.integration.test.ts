/**
 * Integration: CredentialBrokerSupervisor starts the real broker child
 * (credential-broker-main.ts) against a fake admin serving
 * GET /agents/{id}/credential-routes[/resolved] and a fake upstream. A caller
 * standing in for Claude's curl goes through the broker's loopback port and
 * never holds the credential; the upstream sees it injected. The supervisor
 * restarts a broker that died on the next config-sync tick.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  hasEnabledCredentialRoutes,
  type ResolvedCredentialRoute,
} from "./credential-broker-routes.ts";
import { CredentialBrokerSupervisor } from "./credential-broker-supervisor.ts";

const AGENT_ID = "broker-it-agent";
const KEY = "it-fake-runtime-key-3b7e";
const SECRET = "it-fake-route-secret-c4d9";

interface Upstream {
  url: string;
  seen: Array<{ method: string; path: string; auth: string | null }>;
  stop(): void;
}

function startUpstream(): Upstream {
  const up: Upstream = { url: "", seen: [], stop: () => {} };
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      const auth = req.headers.get("authorization");
      up.seen.push({ method: req.method, path: u.pathname, auth });
      // A careless upstream that echoes the credential back.
      return Response.json({ path: u.pathname, echoed: auth });
    },
  });
  up.url = `http://127.0.0.1:${srv.port}`;
  up.stop = () => void srv.stop(true);
  return up;
}

interface FakeAdmin {
  url: string;
  routes: ResolvedCredentialRoute[];
  stop(): void;
}

function startFakeAdmin(): FakeAdmin {
  const admin: FakeAdmin = { url: "", routes: [], stop: () => {} };
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) {
        return new Response("{}", { status: 403 });
      }
      if (path === `/agents/${AGENT_ID}/credential-routes/resolved`) {
        return Response.json({ routes: admin.routes });
      }
      if (path === `/agents/${AGENT_ID}/credential-routes`) {
        return Response.json({
          routes: admin.routes.map((r) => ({
            name: r.name,
            kind: r.kind,
            enabled: true,
          })),
        });
      }
      return new Response("{}", { status: 404 });
    },
  });
  admin.url = `http://127.0.0.1:${srv.port}`;
  admin.stop = () => void srv.stop(true);
  return admin;
}

function route(upstream: string): ResolvedCredentialRoute {
  return {
    id: "r1",
    name: "tasks",
    kind: "http",
    upstream: `${upstream}/api/`,
    policy: { methods: ["GET"], paths: ["/tasks", "/tasks/*"] },
    credential: { source: "agent-env:TASKS_TOKEN", value: SECRET },
  };
}

let admin: FakeAdmin;
let upstream: Upstream;
let sup: CredentialBrokerSupervisor;

beforeEach(() => {
  admin = startFakeAdmin();
  upstream = startUpstream();
  sup = new CredentialBrokerSupervisor({
    apiUrl: admin.url,
    agentId: AGENT_ID,
    apiKey: KEY,
    port: 0,
    shouldRun: () =>
      hasEnabledCredentialRoutes({
        apiUrl: admin.url,
        agentId: AGENT_ID,
        apiKey: KEY,
      }),
    log: () => {},
  });
});

afterEach(async () => {
  await sup.stop();
  admin.stop();
  upstream.stop();
});

const broker = (path: string, init?: RequestInit) =>
  fetch(`http://127.0.0.1:${sup.port}${path}`, init);

describe("credential broker (real child)", () => {
  it("stays inert while the agent has no routes", async () => {
    await sup.refresh();
    expect(sup.pid).toBeNull();
    expect(sup.port).toBeNull();
  });

  it("injects the credential, replaces client auth, enforces policy and redacts", async () => {
    admin.routes = [route(upstream.url)];
    await sup.refresh();
    expect(sup.port).toBeGreaterThan(0);

    const ok = await broker("/tasks/tasks/t-1", {
      headers: { Authorization: "Bearer client-placeholder" },
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { path: string; echoed: string };
    expect(body.path).toBe("/api/tasks/t-1");
    expect(body.echoed).not.toContain(SECRET);
    expect(upstream.seen).toEqual([
      { method: "GET", path: "/api/tasks/t-1", auth: `Bearer ${SECRET}` },
    ]);

    const denied = await broker("/tasks/tasks/t-1", { method: "DELETE" });
    expect(denied.status).toBe(403);
    const deniedPath = await broker("/tasks/admin");
    expect(deniedPath.status).toBe(403);
    expect(upstream.seen).toHaveLength(1);
  });

  it("brokers an additive-pair GET and denies a write on the same path", async () => {
    admin.routes = [
      {
        ...route(upstream.url),
        policy: {
          methods: [],
          paths: [],
          rules: [
            { method: "GET", path: "/agents/broker-it-agent/envs" },
            { method: "POST", path: "/agents/broker-it-agent/asks" },
          ],
        },
      },
    ];
    await sup.refresh();
    expect((await broker("/tasks/agents/broker-it-agent/envs")).status).toBe(
      200,
    );
    const denied = await broker("/tasks/agents/broker-it-agent/envs", {
      method: "POST",
    });
    expect(denied.status).toBe(403);
    expect(upstream.seen).toHaveLength(1);
  });

  it("picks up route changes on refresh", async () => {
    admin.routes = [route(upstream.url)];
    await sup.refresh();
    expect((await broker("/other/x")).status).toBe(404);
    admin.routes = [
      route(upstream.url),
      { ...route(upstream.url), id: "r2", name: "other" },
    ];
    await sup.refresh();
    expect((await broker("/other/tasks")).status).toBe(200);
  });

  it("restarts a broker that died on the next refresh", async () => {
    admin.routes = [route(upstream.url)];
    await sup.refresh();
    const firstPid = sup.pid as number;
    process.kill(firstPid, "SIGKILL");
    for (let i = 0; i < 100 && sup.pid !== null; i++) await Bun.sleep(20);
    expect(sup.pid).toBeNull();

    await sup.refresh();
    expect(sup.pid).not.toBeNull();
    expect(sup.pid).not.toBe(firstPid);
    expect((await broker("/tasks/tasks")).status).toBe(200);
  });
});
