/**
 * A cookie that claims admin for an email no longer on the allow-list loses
 * admin on the next request, on the JSON API and in the console.
 */
import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import { createIsAdminSession } from "./admin-session.ts";
import { createUIAuthMiddleware } from "./admin-ui.ts";
import { createPrincipalsApp } from "./principals-api.ts";

const SECRET = "test-session-secret-exactly-32-bytes!";
const cookie = async (email: string, isAdmin: boolean, userId = "u1") =>
  `admin_session=${await sign(
    {
      userId,
      email,
      isAdmin,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SECRET,
    "HS256",
  )}`;

describe("admin demotion takes effect on the next request", () => {
  const listed = createIsAdminSession({
    adminAllowedEmails: ["admin@example.com"],
  });

  const api = (isAdminSession?: typeof listed) =>
    createPrincipalsApp({
      lookup: { lookup: async () => null } as never,
      sessionSecret: SECRET,
      agentTokenService: { validate: async () => null },
      ...(isAdminSession ? { isAdminSession } : {}),
    } as never);

  it("API: a demoted admin cookie gets 403 on an admin-only route", async () => {
    const res = await api(listed).request("/principals/lookup?q=x", {
      headers: { Cookie: await cookie("demoted@example.com", true) },
    });
    expect(res.status).toBe(403);
  });

  it("API: a listed admin passes the admin check", async () => {
    const res = await api(listed).request("/principals/lookup?q=x", {
      headers: { Cookie: await cookie("Admin@Example.com", false) },
    });
    expect(res.status).not.toBe(403);
    expect(res.status).not.toBe(401);
  });

  it("API: without the dependency the cookie claim is used (unchanged)", async () => {
    const res = await api().request("/principals/lookup?q=x", {
      headers: { Cookie: await cookie("demoted@example.com", true) },
    });
    expect(res.status).not.toBe(403);
  });

  const consoleApp = (devAuthEnabled = false) => {
    const app = new Hono();
    app.use(
      "*",
      createUIAuthMiddleware(SECRET, {
        adminAllowedEmails: ["admin@example.com"],
        devAuthEnabled,
      }) as never,
    );
    app.get("/", (c) =>
      c.json({
        isAdmin: (c as never as { var: { isAdmin: boolean } }).var.isAdmin,
      }),
    );
    return app;
  };

  it("console: a demoted admin cookie loses admin without waiting for renewal", async () => {
    const res = await consoleApp().request("/", {
      headers: { Cookie: await cookie("demoted@example.com", true) },
    });
    expect(await res.json()).toEqual({ isAdmin: false });
  });

  it("console: listed email is admin; dev-login still works when dev auth is on", async () => {
    const a = await consoleApp().request("/", {
      headers: { Cookie: await cookie("admin@example.com", false) },
    });
    expect(await a.json()).toEqual({ isAdmin: true });
    const d = await consoleApp(true).request("/", {
      headers: { Cookie: await cookie("dev@localhost", true, "dev") },
    });
    expect(await d.json()).toEqual({ isAdmin: true });
  });
});
