/**
 * admin/src/console-session.unit.test.ts
 * Session ids in the console cookie: issue at sign-in, keep through renewal,
 * and the root check that treats an ended cookie as absent.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { sign, verify } from "hono/jwt";
import { createUIAuthMiddleware } from "./admin-ui.ts";
import {
  type EndedSessionStore,
  endedSessionCheck,
  newSessionId,
  sessionIdFor,
} from "./console-session.ts";

const SECRET = "test-session-secret-exactly-32-bytes!";
const HOUR = 60 * 60;

async function token(
  claims: Record<string, unknown> = {},
  ageSeconds = 0,
): Promise<string> {
  const iat = Math.floor(Date.now() / 1000) - ageSeconds;
  return sign(
    {
      userId: "u1",
      email: "pat@example.com",
      isAdmin: false,
      iat,
      exp: iat + 7 * 24 * HOUR,
      ...claims,
    },
    SECRET,
    "HS256",
  );
}

function fakeStore(ended: string[] = []) {
  const lookups: string[] = [];
  const store: EndedSessionStore = {
    isEnded: async (sid) => {
      lookups.push(sid);
      return ended.includes(sid);
    },
    end: async () => {},
  };
  return { store, lookups };
}

const failingStore: EndedSessionStore = {
  isEnded: async () => {
    throw new Error("store offline");
  },
  end: async () => {
    throw new Error("store offline");
  },
};

function renewingApp() {
  const app = new Hono();
  app.use(
    "*",
    createUIAuthMiddleware(SECRET, {
      adminAllowedEmails: ["admin@example.com"],
    }) as never,
  );
  app.get("/", (c) => c.text("ok"));
  return app;
}

async function renewedClaims(cookie: string) {
  const res = await renewingApp().request("/", {
    headers: { cookie: `admin_session=${cookie}` },
  });
  const value = /admin_session=([^;]+)/.exec(
    res.headers.get("set-cookie") ?? "",
  )?.[1];
  return value ? await verify(value, SECRET, "HS256") : null;
}

describe("sessionIdFor", () => {
  it("returns the cookie's own sid", () => {
    expect(sessionIdFor({ sid: "abc", email: "pat@example.com" })).toBe("abc");
  });

  it("derives one stable id per person when there is no sid", () => {
    const a = sessionIdFor({ email: "Pat@Example.com" });
    expect(a).toBe(sessionIdFor({ email: "pat@example.com" }));
    expect(a).not.toBe(sessionIdFor({ email: "sam@example.com" }));
    expect(a).not.toContain("pat");
  });
});

describe("cookies without a sid", () => {
  it("share one id per person, apart from that person's cookies with a sid", () => {
    const email = "pat@example.com";
    expect(sessionIdFor({ email })).toBe(sessionIdFor({ email }));
    expect(sessionIdFor({ sid: "own", email })).not.toBe(
      sessionIdFor({ email }),
    );
  });
});

describe("newSessionId", () => {
  it("issues a fresh id every time, distinct from any derived id", () => {
    const first = newSessionId();
    expect(first).not.toBe(newSessionId());
    expect(first.startsWith("email-")).toBe(false);
  });
});

describe("renewal keeps the session id", () => {
  it("keeps the sid of the cookie being renewed", async () => {
    const claims = await renewedClaims(await token({ sid: "s-1" }, 2 * HOUR));
    expect(claims?.sid).toBe("s-1");
  });

  it("gives a cookie without a sid the derived id", async () => {
    const claims = await renewedClaims(await token({}, 2 * HOUR));
    expect(claims?.sid).toBe(sessionIdFor({ email: "pat@example.com" }));
  });
});

function checkedApp(store: EndedSessionStore) {
  const app = new Hono();
  app.use("*", endedSessionCheck({ store, sessionSecret: SECRET }));
  app.get("/seen", (c) =>
    c.json({
      cookie: getCookie(c, "admin_session") ?? null,
      other: getCookie(c, "tz") ?? null,
    }),
  );
  app.get("/signin", (c) => {
    setCookie(c, "admin_session", "fresh", { path: "/" });
    return c.text("ok");
  });
  app.get("/raw", () => new Response("raw"));
  return app;
}

describe("endedSessionCheck", () => {
  it("passes a live cookie through untouched", async () => {
    const value = await token({ sid: "live" });
    const res = await checkedApp(fakeStore(["other"]).store).request("/seen", {
      headers: { cookie: `admin_session=${value}` },
    });
    expect(await res.json()).toEqual({ cookie: value, other: null });
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("hides an ended cookie, keeps the others, and clears it", async () => {
    const value = await token({ sid: "gone" });
    const res = await checkedApp(fakeStore(["gone"]).store).request("/seen", {
      headers: {
        cookie: `tz=UTC; admin_session=${value}`,
        authorization: "Bearer example",
      },
    });
    expect(await res.json()).toEqual({ cookie: null, other: "UTC" });
    expect(res.headers.get("set-cookie")).toContain("admin_session=;");
  });

  it("clears the cookie on a response built without the context", async () => {
    const res = await checkedApp(fakeStore(["gone"]).store).request("/raw", {
      headers: { cookie: `admin_session=${await token({ sid: "gone" })}` },
    });
    expect(res.headers.get("set-cookie")).toContain("admin_session=;");
  });

  it("leaves a newly issued cookie in place", async () => {
    const res = await checkedApp(fakeStore(["gone"]).store).request("/signin", {
      headers: { cookie: `admin_session=${await token({ sid: "gone" })}` },
    });
    expect(res.headers.getSetCookie()).toEqual(["admin_session=fresh; Path=/"]);
  });

  it("looks up nothing without a verifiable cookie", async () => {
    const { store, lookups } = fakeStore();
    const app = checkedApp(store);
    await app.request("/seen");
    await app.request("/seen", {
      headers: { cookie: "admin_session=not-a-token" },
    });
    expect(lookups).toEqual([]);
  });

  it("answers 503 and keeps the cookie when the lookup fails", async () => {
    const res = await checkedApp(failingStore).request("/seen", {
      headers: { cookie: `admin_session=${await token({ sid: "s" })}` },
    });
    expect(res.status).toBe(503);
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});
