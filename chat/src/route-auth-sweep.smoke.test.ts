/**
 * chat/src/route-auth-sweep.smoke.test.ts
 *
 * Every route of the composed chat service must reject an unauthenticated
 * request, or be on an explicit public list with a reason. Mounted in-process
 * with in-memory fakes (no DB); each fake throws if an unauthenticated request
 * reaches it.
 */

import { describe, expect, it } from "bun:test";
import {
  type PublicRoute,
  type SweepApp,
  sweepRouteAuth,
} from "@app-vitals/agent-lib/route-auth-sweep";
import { createChatServiceApp } from "./app.ts";
import { createMessagesRoutes } from "./routes/messages.ts";
import { createThreadsRoutes } from "./routes/threads.ts";
import { createTokensRoutes } from "./routes/tokens.ts";

/** A fake service whose every method fails the test if it is reached. */
function unreachable<T>(): T {
  return new Proxy(
    {},
    {
      get: (_t, name) => () => {
        throw new Error(`${String(name)} must not be reached unauthenticated`);
      },
    },
  ) as T;
}

async function unreachableCall(): Promise<never> {
  throw new Error("must not be reached unauthenticated");
}

const PUBLIC_ROUTES: PublicRoute[] = [
  { method: "GET", path: "/health", reason: "Liveness probe" },
];

function makeApp() {
  return createChatServiceApp({
    tokenService: unreachable(),
    threadService: unreachable(),
    messageService: unreachable(),
    scopeResolver: unreachableCall,
    replyNotifier: unreachableCall,
  });
}

/** Every route module, with the prefix app.ts mounts it under. */
const ROUTE_MODULES: Array<[prefix: string, make: () => SweepApp]> = [
  ["/tokens", () => createTokensRoutes(unreachable())],
  ["/threads", () => createThreadsRoutes(unreachable(), unreachable())],
  [
    "/threads/:threadId/messages",
    () => createMessagesRoutes(unreachable(), unreachable()),
  ],
];

/** Distinct `METHOD path` keys, leaving out wildcard middleware entries. */
function routeKeys(app: SweepApp, prefix = ""): Set<string> {
  return new Set(
    app.routes
      .filter((r) => !(r.method === "ALL" && r.path.includes("*")))
      .map((r) => {
        const path =
          prefix && r.path === "/" ? prefix : `${prefix}${String(r.path)}`;
        return `${r.method} ${path}`;
      }),
  );
}

describe("chat service route authentication sweep", () => {
  it("no route answers unauthenticated requests", async () => {
    const result = await sweepRouteAuth(makeApp(), {
      publicRoutes: PUBLIC_ROUTES,
    });
    expect(result.open).toEqual([]);
    expect(result.stale).toEqual([]);
    expect(result.checked).toBeGreaterThan(0);
  });

  it("the swept app holds exactly the routes of every route module", () => {
    const swept = routeKeys(makeApp());
    for (const p of PUBLIC_ROUTES) swept.delete(`${p.method} ${p.path}`);

    const declared = ROUTE_MODULES.flatMap(([prefix, make]) => {
      const keys = [...routeKeys(make(), prefix)];
      expect(keys.length).toBeGreaterThan(0);
      return keys;
    });

    expect([...swept].sort()).toEqual(declared.sort());
  });
});
