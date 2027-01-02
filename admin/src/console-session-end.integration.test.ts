/**
 * admin/src/console-session-end.integration.test.ts
 * Sign-out ends the session on the server, for that browser only. Composes the
 * root the way admin-boot.ts does (root check, then the admin UI, a JSON API
 * route and an extension route) over the real Prisma store.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { Hono } from "hono";
import { sign, verify } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";
import { mountRouteContributions } from "./admin-extension.ts";
import { makeMockDeps, SESSION_SECRET } from "./admin-ui.fixtures.ts";
import { createAdminUIApp, createUIAuthMiddleware } from "./admin-ui.ts";
import { createAdminAuthFactory } from "./api-auth.ts";
import {
  type EndedSessionStore,
  endedSessionCheck,
  PrismaEndedSessionStore,
  sessionIdFor,
} from "./console-session.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const EMAIL = "admin@example.com";
const DAY_MS = 24 * 60 * 60 * 1000;
const PAGES = [
  "/admin/session.json",
  "/admin/agents",
  "/agents-probe",
  "/admin/ext",
];

/** A cookie old enough that any accepted request would renew it. */
async function cookie(sid?: string): Promise<string> {
  const iat = Math.floor(Date.now() / 1000) - 2 * 60 * 60;
  const value = await sign(
    {
      userId: "u1",
      email: EMAIL,
      isAdmin: true,
      ...(sid ? { sid } : {}),
      iat,
      exp: iat + 7 * 24 * 60 * 60,
    },
    SESSION_SECRET,
    "HS256",
  );
  return `admin_session=${value}`;
}

function buildRoot(store: EndedSessionStore) {
  const root = new Hono();
  root.use("*", endedSessionCheck({ store, sessionSecret: SESSION_SECRET }));

  const api = new Hono();
  api.use(
    "*",
    createAdminAuthFactory({
      sessionSecret: SESSION_SECRET,
      agentTokenService: { validate: async () => null },
    })(),
  );
  api.get("/", (c) => c.json({ ok: true }));
  root.route("/agents-probe", api);

  root.route(
    "/",
    createAdminUIApp(
      makeMockDeps({
        endedSessions: store,
        adminAllowedEmails: [EMAIL],
      }),
    ),
  );

  const extension = new Hono();
  extension.use(
    "*",
    createUIAuthMiddleware(SESSION_SECRET, {
      adminAllowedEmails: [EMAIL],
    }) as never,
  );
  extension.get("/", (c) => c.json({ ok: true }));
  mountRouteContributions(root, [{ path: "/admin/ext", app: extension }]);
  return root;
}

type Root = ReturnType<typeof buildRoot>;

const get = (root: Root, path: string, value: string, extra = {}) =>
  root.request(path, { headers: { cookie: value, ...extra } });

const signOut = (root: Root, value: string) =>
  root.request("/admin/logout", {
    method: "POST",
    headers: { cookie: value },
  });

const renewedCookie = (res: Response): string | undefined =>
  /admin_session=([^;,]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];

async function expectRefused(root: Root, value: string) {
  for (const path of PAGES) {
    for (const extra of [{}, { authorization: "Bearer example" }]) {
      const res = await get(root, path, value, extra);
      expect(res.status, path).toBe(401);
      expect(renewedCookie(res), path).toBeUndefined();
      expect(res.headers.get("set-cookie"), path).toContain("admin_session=;");
    }
    // A page navigation goes to the sign-in page instead.
    const page = await get(root, "/admin/session.json", value, {
      accept: "text/html",
    });
    expect(page.status).toBe(302);
  }
}

describeOrSkip("console sign-out (integration)", () => {
  let prisma: PrismaClient;
  let store: PrismaEndedSessionStore;
  let root: Root;

  beforeAll(() => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    store = new PrismaEndedSessionStore(prisma);
    root = buildRoot(store);
  });

  beforeEach(async () => {
    await prisma.endedConsoleSession.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("refuses a copy of a signed-out cookie everywhere; the other browser keeps working", async () => {
    const mine = await cookie("browser-a");
    const other = await cookie("browser-b");
    for (const path of PAGES) {
      expect((await get(root, path, mine)).status, path).toBe(200);
    }

    const before = Date.now();
    expect((await signOut(root, mine)).status).toBe(302);
    const row = await prisma.endedConsoleSession.findUnique({
      where: { sid: "browser-a" },
    });
    const ttl = (row?.expiresAt.getTime() ?? 0) - before;
    expect(ttl).toBeGreaterThanOrEqual(7 * DAY_MS);
    expect(ttl).toBeLessThan(7 * DAY_MS + 60_000);

    await expectRefused(root, mine);
    for (const path of PAGES) {
      expect((await get(root, path, other)).status, path).toBe(200);
    }
    const res = await get(root, "/admin/session.json", other);
    const renewed = renewedCookie(res) as string;
    expect((await verify(renewed, SESSION_SECRET, "HS256")).sid).toBe(
      "browser-b",
    );
  });

  it("keeps a cookie without a sid working, and signing it out ends its renewals too", async () => {
    const legacy = await cookie();
    const res = await get(root, "/admin/session.json", legacy);
    expect(res.status).toBe(200);
    const renewed = `admin_session=${renewedCookie(res)}`;

    expect((await signOut(root, legacy)).status).toBe(302);
    expect(
      await prisma.endedConsoleSession.findUnique({
        where: { sid: sessionIdFor({ email: EMAIL }) },
      }),
    ).not.toBeNull();
    await expectRefused(root, legacy);
    await expectRefused(root, renewed);
    // A later sign-in carries its own sid and is unaffected.
    const fresh = await cookie("browser-c");
    expect((await get(root, "/admin/session.json", fresh)).status).toBe(200);
  });

  it("prunes expired rows on sign-out and accepts a repeat sign-out", async () => {
    await prisma.endedConsoleSession.create({
      data: { sid: "old", expiresAt: new Date(Date.now() - 1000) },
    });
    await store.end("again", new Date(Date.now() + DAY_MS));
    await store.end("again", new Date(Date.now() + DAY_MS));
    const rows = await prisma.endedConsoleSession.findMany();
    expect(rows.map((r) => r.sid)).toEqual(["again"]);
  });

  it("answers 503 and keeps the cookie when the lookup fails", async () => {
    // A real client pointed at a port nothing listens on.
    const offline = createAdminPrismaClient("postgresql://127.0.0.1:1/example");
    const broken = buildRoot(new PrismaEndedSessionStore(offline));
    const value = await cookie("browser-d");
    for (const res of [
      await get(broken, "/admin/session.json", value),
      await signOut(broken, value),
    ]) {
      expect(res.status).toBe(503);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(res.headers.get("location")).toBeNull();
    }
    await offline.$disconnect();
  });

  it("answers 503 and does not report success when the write fails", async () => {
    const readOnly = buildRoot({
      isEnded: (sid) => store.isEnded(sid),
      end: async () => {
        throw new Error("write refused");
      },
    });
    const value = await cookie("browser-e");
    const res = await signOut(readOnly, value);
    expect(res.status).toBe(503);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("location")).toBeNull();
    expect((await get(readOnly, "/admin/session.json", value)).status).toBe(
      200,
    );
  });
});
