/**
 * admin/src/account-allowed-services-api.smoke.test.ts
 * Smoke tests for the account-scoped allowlist routes (AENV-2.3). In-process
 * app.request() with in-memory doubles.
 */

import { describe, expect, it } from "bun:test";
import { createAccountAllowedServicesApp } from "./account-allowed-services-api.ts";
import type { AllowedServiceView } from "./account-service-allowlist.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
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

function build() {
  const calls: string[] = [];
  const app = createAccountAllowedServicesApp({
    sessionSecret: "s".repeat(32),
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
});
