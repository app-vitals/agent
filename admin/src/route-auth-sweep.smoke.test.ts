/**
 * admin/src/route-auth-sweep.smoke.test.ts
 *
 * Every route of the runtime API app (createAgentRuntimeApp) and the admin
 * API app (createAdminApp) must reject an unauthenticated request, or be on
 * an explicit public list with a reason. Mounted like
 * tools-token-policy.smoke.test.ts: in-process, in-memory fakes, no DB.
 */

import { describe, expect, it } from "bun:test";
import {
  assertRoutesAuthenticated,
  type PublicRoute,
  type SweepApp,
  sweepRouteAuth,
} from "@app-vitals/agent-lib/route-auth-sweep";
import { Hono } from "hono";
import { type AdminDeps, createAdminApp } from "./agents-api.ts";
import { createAgentRuntimeApp } from "./api.ts";
import { type ChatApiDeps, createChatApiApp } from "./chat-api.ts";

const sessionSecret = "s".repeat(32);

const agentTokenService = {
  validate: async () => null,
  create: async () => {
    throw new Error("must not be reached unauthenticated");
  },
  listForAgent: async () => [],
};

// The sweep found no unauthenticated route in either app, so both public
// lists are empty. Add an entry (method, path, reason) to declare a route
// public; a stale entry fails the sweep.
const RUNTIME_PUBLIC: PublicRoute[] = [];
const ADMIN_PUBLIC: PublicRoute[] = [];
const CHAT_API_PUBLIC: PublicRoute[] = [];

function makeRuntime(): SweepApp {
  return createAgentRuntimeApp({
    agentEnvService: {
      getConfigBundle: async () => ({ env: {}, allowedTools: [] }),
    },
    agentCronJobService: { list: async () => [] },
    agentService: { getById: async () => null },
    agentPluginService: { listEnabled: async () => [] },
    agentTokenService,
    sessionSecret,
  } as unknown as Parameters<typeof createAgentRuntimeApp>[0]);
}

function makeAdmin(): SweepApp {
  return createAdminApp({
    agentService: { exists: async () => true },
    agentTokenService,
    agentMemberService: { listByEmail: async () => [] },
    agentEnvService: {},
    sessionSecret,
  } as unknown as AdminDeps);
}

function makeChatApi(): SweepApp {
  return createChatApiApp({
    agents: {
      listOptions: async () => [],
      getDetail: async () => null,
    },
    callerScopeResolver: async () => ({ kind: "all" }),
    isAdminEmail: () => false,
    agentTokenService,
    sessionSecret,
  } as ChatApiDeps);
}

describe("route authentication sweep", () => {
  it("chat API app: no route answers unauthenticated requests", async () => {
    const result = await sweepRouteAuth(makeChatApi(), {
      publicRoutes: CHAT_API_PUBLIC,
    });
    await assertRoutesAuthenticated(makeChatApi(), {
      publicRoutes: CHAT_API_PUBLIC,
    });
    expect(result.checked).toBeGreaterThan(0);
  });

  it("runtime API app: no route answers unauthenticated requests", async () => {
    const result = await sweepRouteAuth(makeRuntime(), {
      publicRoutes: RUNTIME_PUBLIC,
    });
    await assertRoutesAuthenticated(makeRuntime(), {
      publicRoutes: RUNTIME_PUBLIC,
    });
    expect(result.checked).toBeGreaterThan(0);
  });

  it("admin API app: no route answers unauthenticated requests", async () => {
    const result = await sweepRouteAuth(makeAdmin(), {
      publicRoutes: ADMIN_PUBLIC,
    });
    await assertRoutesAuthenticated(makeAdmin(), {
      publicRoutes: ADMIN_PUBLIC,
    });
    expect(result.checked).toBeGreaterThan(0);
  });

  it("flags an undeclared open route", async () => {
    const open = new Hono();
    open.get("/open", (c) => c.json({ ok: true }));
    await expect(assertRoutesAuthenticated(open)).rejects.toThrow("GET /open");
  });
});
