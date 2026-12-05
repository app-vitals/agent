import { describe, expect, test } from "bun:test";
import {
  assertRoutesAuthenticated,
  fillPathParams,
  type SweepApp,
  sweepRouteAuth,
} from "./route-auth-sweep.ts";

type Handler = (path: string) => Response;

function fakeApp(
  routes: Array<{ method: string; path: string; respond?: Handler }>,
): SweepApp & { requested: string[] } {
  const requested: string[] = [];
  return {
    requested,
    routes: routes.map(({ method, path }) => ({ method, path })),
    request(path, init) {
      requested.push(`${init?.method} ${path}`);
      const r = routes.find(
        (x) =>
          x.method.toUpperCase() === init?.method &&
          fillPathParams(x.path) === path,
      );
      return (r?.respond ?? (() => new Response("", { status: 404 })))(path);
    },
  };
}

const deny: Handler = () => new Response("", { status: 401 });
const ok: Handler = () => new Response("ok", { status: 200 });

describe("sweepRouteAuth", () => {
  test("passes when every route is authenticated", async () => {
    const app = fakeApp([
      { method: "GET", path: "/a", respond: deny },
      {
        method: "POST",
        path: "/b",
        respond: () => new Response("", { status: 403 }),
      },
      {
        method: "GET",
        path: "/c",
        respond: () =>
          new Response(null, {
            status: 302,
            headers: { location: "/login?next=/c" },
          }),
      },
    ]);
    const res = await sweepRouteAuth(app);
    expect(res).toEqual({ open: [], stale: [], checked: 3 });
    await assertRoutesAuthenticated(app);
  });

  test("reports an open route and the assertion tells how to fix it", async () => {
    const app = fakeApp([
      { method: "GET", path: "/a", respond: deny },
      { method: "GET", path: "/open", respond: ok },
    ]);
    const res = await sweepRouteAuth(app);
    expect(res.open).toEqual([{ method: "GET", path: "/open", status: 200 }]);
    await expect(assertRoutesAuthenticated(app)).rejects.toThrow(
      /GET \/open -> 200[\s\S]*add authentication[\s\S]*declare it public/i,
    );
  });

  test("redirect elsewhere than login is open", async () => {
    const app = fakeApp([
      {
        method: "GET",
        path: "/r",
        respond: () =>
          new Response(null, { status: 302, headers: { location: "/home" } }),
      },
    ]);
    expect((await sweepRouteAuth(app)).open).toHaveLength(1);
  });

  test("public routes are ignored and not requested", async () => {
    const app = fakeApp([{ method: "GET", path: "/health", respond: ok }]);
    const res = await sweepRouteAuth(app, {
      publicRoutes: [{ method: "get", path: "/health", reason: "probe" }],
    });
    expect(res.open).toEqual([]);
    expect(app.requested).toEqual([]);
  });

  test("stale public entries are reported", async () => {
    const app = fakeApp([{ method: "GET", path: "/a", respond: deny }]);
    const publicRoutes = [{ method: "GET", path: "/gone", reason: "old" }];
    const res = await sweepRouteAuth(app, { publicRoutes });
    expect(res.stale).toEqual(publicRoutes);
    await expect(
      assertRoutesAuthenticated(app, { publicRoutes }),
    ).rejects.toThrow(/stale[\s\S]*GET \/gone \(old\)/);
  });

  test("fills path parameters and skips middleware entries", async () => {
    const app = fakeApp([
      { method: "ALL", path: "/*", respond: ok },
      { method: "GET", path: "/u/:id/p/:pid{[0-9]+}", respond: deny },
      { method: "GET", path: "/f/*", respond: deny },
    ]);
    const res = await sweepRouteAuth(app);
    expect(res).toEqual({ open: [], stale: [], checked: 2 });
    expect(app.requested).toEqual(["GET /u/1/p/1", "GET /f/x"]);
  });

  test("an ALL entry on a concrete path is a real handler and is checked", async () => {
    const app = fakeApp([{ method: "GET", path: "/any", respond: ok }]);
    app.routes = [{ method: "ALL", path: "/any" }];
    const res = await sweepRouteAuth(app);
    expect(res.open).toEqual([{ method: "ALL", path: "/any", status: 200 }]);
  });

  test("duplicate method+path entries are requested once", async () => {
    const app = fakeApp([
      { method: "GET", path: "/a", respond: deny },
      { method: "GET", path: "/a", respond: deny },
    ]);
    expect((await sweepRouteAuth(app)).checked).toBe(1);
  });

  test("custom login path", async () => {
    const app = fakeApp([
      {
        method: "GET",
        path: "/a",
        respond: () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://x.test/signin" },
          }),
      },
    ]);
    expect((await sweepRouteAuth(app, { loginPath: "/signin" })).open).toEqual(
      [],
    );
  });
});
