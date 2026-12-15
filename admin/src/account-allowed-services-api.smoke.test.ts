/**
 * admin/src/account-allowed-services-api.smoke.test.ts
 * Smoke tests for the account-scoped allowlist routes (AENV-2.3). In-process
 * app.request() with in-memory doubles.
 */

import { describe, expect, it } from "bun:test";
import { createAccountAllowedServicesApp } from "./account-allowed-services-api.ts";
import type { AllowedServiceView } from "./account-service-allowlist.ts";
import { makeSessionCookie } from "./admin-ui.fixtures.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import type { CallerScope } from "./caller-scope.ts";
import { ConflictError, NotFoundError } from "./errors.ts";

const ADMIN_KEY = "admin-key";
const READ_KEY = "read-key";
const SCOPED_KEY = "scoped-key";
const NOW = new Date("2026-01-01T00:00:00.000Z");

function view(over: Partial<AllowedServiceView> = {}): AllowedServiceView {
  return {
    id: "e1",
    accountId: "acct1",
    registryId: "reg1",
    repository: "postgres",
    tag: "16",
    digest: `sha256:${"a".repeat(64)}`,
    scanStatus: "not_scanned",
    approvedAt: NOW,
    approvedBy: "admin",
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

const SECRET = "s".repeat(32);

/** Scope per session email: an owner of acct1, an owner of acct2, a member. */
const SCOPES: Record<string, CallerScope> = {
  "owner@x.com": {
    kind: "scoped",
    accountId: "acct1",
    agentIds: [],
    role: "owner",
  },
  "other@x.com": {
    kind: "scoped",
    accountId: "acct2",
    agentIds: [],
    role: "owner",
  },
  "member@x.com": {
    kind: "scoped",
    accountId: "acct1",
    agentIds: [],
    role: "member",
  },
};

function build() {
  const calls: string[] = [];
  const app = createAccountAllowedServicesApp({
    sessionSecret: SECRET,
    callerScopeResolver: async (email: string) =>
      SCOPES[email] ?? { kind: "scoped", accountId: null, agentIds: [] },
    adminApiKeys: parseAdminApiKeys(
      `admin:${ADMIN_KEY}:*,reader:${READ_KEY}:platform.read,scoped:${SCOPED_KEY}:agent-1`,
    ),
    agentTokenService: { validate: async () => null },
    allowlist: {
      list: async (accountId: string) => {
        calls.push(`list:${accountId}`);
        return [view({ accountId })];
      },
      remove: async (accountId: string, id: string) => {
        calls.push(`remove:${accountId}:${id}`);
        if (id === "missing")
          throw new NotFoundError("Allowed service not found");
        if (id === "used") throw new ConflictError("used by agent(s): a");
      },
    },
    adder: {
      add: async (accountId: string, input) => {
        calls.push(`add:${accountId}:${input.repository}:${input.tag}`);
        if (input.repository === "dup") throw new ConflictError("duplicate");
        return view({
          accountId,
          repository: input.repository,
          tag: input.tag,
          approvedBy: input.approvedBy ?? null,
        });
      },
    },
  });
  return { app, calls };
}

const H = (key: string) => ({
  Authorization: `Bearer ${key}`,
  "Content-Type": "application/json",
});

const BASE = "/accounts/acct1/allowed-services";

describe("account allowed services API", () => {
  it("lists entries for the path's account", async () => {
    const { app, calls } = build();
    const res = await app.request(BASE, { headers: H(ADMIN_KEY) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entries[0]).toMatchObject({
      accountId: "acct1",
      scanStatus: "not_scanned",
    });
    expect(calls).toEqual(["list:acct1"]);
  });

  it("lets a platform reader read but not write", async () => {
    const { app, calls } = build();
    expect((await app.request(BASE, { headers: H(READ_KEY) })).status).toBe(
      200,
    );
    const post = await app.request(BASE, {
      method: "POST",
      headers: H(READ_KEY),
      body: JSON.stringify({ registryId: "reg1", repository: "p", tag: "1" }),
    });
    expect(post.status).toBe(403);
    expect(calls).toEqual(["list:acct1"]);
  });

  it("rejects unauthenticated and agent-scoped callers", async () => {
    const { app } = build();
    expect((await app.request(BASE)).status).toBe(401);
    expect((await app.request(BASE, { headers: H(SCOPED_KEY) })).status).toBe(
      403,
    );
  });

  it("adds an entry by reference (201), 409 on duplicate, 400 on bad body", async () => {
    const { app } = build();
    const add = (body: unknown) =>
      app.request(BASE, {
        method: "POST",
        headers: H(ADMIN_KEY),
        body: JSON.stringify(body),
      });
    const ok = await add({
      registryId: "reg1",
      repository: "postgres",
      tag: "16",
    });
    expect(ok.status).toBe(201);
    expect((await ok.json()).scanStatus).toBe("not_scanned");
    expect(
      (await add({ registryId: "reg1", repository: "dup", tag: "1" })).status,
    ).toBe(409);
    expect((await add({ registryId: "reg1" })).status).toBe(400);
  });

  it("removes an entry (204), 404 unknown, 409 in use", async () => {
    const { app } = build();
    const del = (id: string) =>
      app.request(`${BASE}/${id}`, { method: "DELETE", headers: H(ADMIN_KEY) });
    expect((await del("e1")).status).toBe(204);
    expect((await del("missing")).status).toBe(404);
    expect((await del("used")).status).toBe(409);
  });

  it("suggestions return the common images and change no state", async () => {
    const { app, calls } = build();
    const res = await app.request(`${BASE}/suggestions`, {
      headers: H(ADMIN_KEY),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(
      body.suggestions.map((s: { repository: string }) => s.repository),
    ).toEqual(["postgres", "redis", "mysql", "mongo", "rabbitmq"]);
    expect(calls).toEqual([]);
  });

  describe("account owners (browser session)", () => {
    const session = async (email: string, isAdmin = false) => ({
      Cookie: `admin_session=${await makeSessionCookie(SECRET, "u", email, isAdmin)}`,
      "Content-Type": "application/json",
    });
    const body = JSON.stringify({
      registryId: "reg1",
      repository: "postgres",
      tag: "16",
    });

    it("lets an owner list, add and remove for their own account", async () => {
      const { app, calls } = build();
      const headers = await session("owner@x.com");
      expect((await app.request(BASE, { headers })).status).toBe(200);
      expect(
        (await app.request(BASE, { method: "POST", headers, body })).status,
      ).toBe(201);
      expect(
        (await app.request(`${BASE}/e1`, { method: "DELETE", headers })).status,
      ).toBe(204);
      expect(
        (await app.request(`${BASE}/suggestions`, { headers })).status,
      ).toBe(200);
      expect(calls).toEqual([
        "list:acct1",
        "add:acct1:postgres:16",
        "remove:acct1:e1",
      ]);
    });

    it("attributes an owner's add to the owner", async () => {
      const { app } = build();
      const res = await app.request(BASE, {
        method: "POST",
        headers: await session("owner@x.com"),
        body,
      });
      expect((await res.json()).approvedBy).toBe("owner@x.com");
    });

    it("gives another account's owner 403 on every route", async () => {
      const { app, calls } = build();
      const headers = await session("other@x.com");
      expect((await app.request(BASE, { headers })).status).toBe(403);
      expect(
        (await app.request(BASE, { method: "POST", headers, body })).status,
      ).toBe(403);
      expect(
        (await app.request(`${BASE}/e1`, { method: "DELETE", headers })).status,
      ).toBe(403);
      expect(
        (await app.request(`${BASE}/suggestions`, { headers })).status,
      ).toBe(403);
      expect(calls).toEqual([]);
    });

    it("gives a member 403 and an unknown session 401", async () => {
      const { app, calls } = build();
      const headers = await session("member@x.com");
      expect((await app.request(BASE, { headers })).status).toBe(403);
      expect(
        (await app.request(BASE, { method: "POST", headers, body })).status,
      ).toBe(403);
      expect((await app.request(BASE)).status).toBe(401);
      expect(calls).toEqual([]);
    });

    it("keeps admin sessions and admin keys working for any account", async () => {
      const { app } = build();
      const headers = await session("admin@x.com", true);
      expect((await app.request(BASE, { headers })).status).toBe(200);
      expect(
        (await app.request(BASE, { method: "POST", headers, body })).status,
      ).toBe(201);
    });

    it("does not let an owner's session reach another account's path", async () => {
      const { app } = build();
      const res = await app.request("/accounts/acct2/allowed-services", {
        headers: await session("owner@x.com"),
      });
      expect(res.status).toBe(403);
    });
  });
});
