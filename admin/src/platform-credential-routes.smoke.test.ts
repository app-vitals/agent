/**
 * admin/src/platform-credential-routes.smoke.test.ts
 *
 * The authorization matrix of the credential-routes endpoints with generated
 * platform routes (CREDENTIAL-HIDING-10.1, on for every agent since 11.1), through the real
 * admin route table and auth middleware in-process (app.request) and the real
 * AgentCredentialRouteService over an in-memory Prisma double (no DB). Only
 * the agent's own runtime-kind token reads `resolved`; tools-kind tokens read
 * the masked list; runtime and tools tokens never write; generated routes
 * have no stored row, so admin writes to them are 404.
 */

import { describe, expect, it } from "bun:test";
import { CREDENTIAL_ROUTES_NOT_CONFIGURED_MESSAGE } from "@app-vitals/agent-lib/credential-source";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const ID = "agent-1";
const OTHER = "agent-2";
const RUNTIME = "runtime-token";
const TOOLS = "tools-token";
const OTHER_RUNTIME = "other-runtime-token";
const ADMIN = "admin-key";
const ENV: Record<string, string> = {
  SHIPWRIGHT_TASK_STORE_TOKEN: "ts-smoke-secret",
  SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-smoke-secret",
  SHIPWRIGHT_CHAT_SERVICE_TOKEN: "chat-smoke-secret",
};

const agentTokenService = {
  validate: async (raw: string) =>
    raw === RUNTIME
      ? { agentId: ID, kind: "runtime" as const }
      : raw === TOOLS
        ? { agentId: ID, kind: "tools" as const }
        : raw === OTHER_RUNTIME
          ? { agentId: OTHER, kind: "runtime" as const }
          : null,
};

/** In-memory slice of PrismaClient: no stored routes; platform groups are on for every agent. */
function fakePrisma() {
  return {
    agent: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === ID || where.id === OTHER
          ? { id: where.id, repos: [], createdAt: new Date(0) }
          : null,
    },
    agentMarketplace: { findMany: async () => [] },
    agentCredentialRoute: {
      findMany: async () => [],
      findFirst: async () => null,
      updateMany: async () => ({ count: 0 }),
      deleteMany: async () => ({ count: 0 }),
    },
  };
}

function makeApp() {
  const service = new AgentCredentialRouteService(
    fakePrisma() as never,
    makeTokenCrypto(`${"0".repeat(63)}1`),
    undefined,
    { getValue: async (_id: string, key: string) => ENV[key] ?? null },
    {
      urls: {
        taskStoreUrl: "http://task-store.smoke.svc:4000",
        adminUrl: "http://admin.smoke.svc:3001",
        chatUrl: "http://chat.smoke.svc:3000",
      },
    },
    // The tools token lives in the runtime credential record only.
    {
      resolve: async () => ({
        SHIPWRIGHT_AGENT_TOOLS_API_KEY: ENV.SHIPWRIGHT_AGENT_TOOLS_API_KEY,
      }),
    },
  );
  return createAdminApp({
    agentService: { exists: async () => true },
    agentTokenService,
    agentMemberService: {
      listByEmail: async () => [],
      exists: async () => false,
    },
    agentCredentialRouteService: service,
    sessionSecret: "s".repeat(32),
    adminApiKeys: parseAdminApiKeys(`admin:${ADMIN}:*`),
  } as unknown as AdminDeps);
}

const send = (
  app: ReturnType<typeof makeApp>,
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
) =>
  app.request(path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const base = `/agents/${ID}/credential-routes`;
const NAMES = ["admin", "chat", "gh", "task-store"];

describe("credential routes 403 matrix with generated platform routes", () => {
  const app = makeApp();

  it("resolved: only the agent's own runtime token, and it gets the generated routes with values", async () => {
    const ok = await send(app, RUNTIME, "GET", `${base}/resolved`);
    expect(ok.status).toBe(200);
    const { routes } = (await ok.json()) as {
      routes: Array<{ name: string; credential: { value: string | null } }>;
    };
    expect(routes.map((r) => r.name)).toEqual(NAMES);
    expect(routes.map((r) => r.credential.value)).toEqual([
      ENV.SHIPWRIGHT_AGENT_TOOLS_API_KEY,
      ENV.SHIPWRIGHT_CHAT_SERVICE_TOKEN,
      null, // gh: the broker holds the token
      ENV.SHIPWRIGHT_TASK_STORE_TOKEN,
    ]);
    for (const token of [TOOLS, OTHER_RUNTIME, ADMIN]) {
      const res = await send(app, token, "GET", `${base}/resolved`);
      expect(res.status).toBe(403);
      const text = await res.text();
      for (const v of Object.values(ENV)) expect(text).not.toContain(v);
    }
    expect((await send(app, null, "GET", `${base}/resolved`)).status).toBe(401);
  });

  it("masked list: tools, runtime and admin read the generated routes without values", async () => {
    for (const token of [TOOLS, RUNTIME, ADMIN]) {
      const res = await send(app, token, "GET", base);
      expect(res.status).toBe(200);
      const text = await res.text();
      const { routes } = JSON.parse(text) as {
        routes: Array<{ id: string; name: string }>;
      };
      expect(routes.map((r) => r.id)).toEqual(
        NAMES.map((n) => `platform:${n}`),
      );
      for (const v of Object.values(ENV)) expect(text).not.toContain(v);
    }
  });

  it("writes: runtime and tools tokens are 403, also on generated route ids", async () => {
    for (const token of [TOOLS, RUNTIME]) {
      for (const [method, path] of [
        ["POST", base],
        ["PATCH", `${base}/platform:admin`],
        ["DELETE", `${base}/platform:admin`],
      ] as const) {
        expect(
          (
            await send(
              app,
              token,
              method,
              path,
              method === "DELETE" ? undefined : {},
            )
          ).status,
        ).toBe(403);
      }
    }
  });

  it("writes: an admin gets 404 for a generated route (no stored row)", async () => {
    expect(
      (
        await send(app, ADMIN, "PATCH", `${base}/platform:admin`, {
          enabled: false,
        })
      ).status,
    ).toBe(404);
    expect(
      (await send(app, ADMIN, "DELETE", `${base}/platform:admin`)).status,
    ).toBe(404);
  });

  it("another agent gets the generated routes too (on for every agent)", async () => {
    const res = await send(
      app,
      OTHER_RUNTIME,
      "GET",
      `/agents/${OTHER}/credential-routes/resolved`,
    );
    expect(res.status).toBe(200);
    const { routes } = (await res.json()) as {
      routes: Array<{ name: string }>;
    };
    expect(routes.map((r) => r.name)).toEqual(NAMES);
  });
});

describe("credential routes on an admin that serves none", () => {
  // No agentCredentialRouteService. The runtime reads "no routes" only from
  // this exact 503 body (runtime/credential-broker-routes.ts), so a change to
  // the admin's error shape must fail here.
  const app = createAdminApp({
    agentService: { exists: async () => true },
    agentTokenService,
    agentMemberService: {
      listByEmail: async () => [],
      exists: async () => false,
    },
    sessionSecret: "s".repeat(32),
    adminApiKeys: parseAdminApiKeys(`admin:${ADMIN}:*`),
  } as unknown as AdminDeps);

  it("the masked list answers the runtime token with the not-configured 503", async () => {
    const res = await send(app, RUNTIME, "GET", base);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: CREDENTIAL_ROUTES_NOT_CONFIGURED_MESSAGE,
    });
  });
});
