/**
 * admin/src/principals-api.smoke.test.ts
 * Smoke tests for the admin-only /principals user lookup: accountId and role
 * on the response. In-process app.request(), in-memory lookup double.
 */

import { describe, expect, it } from "bun:test";
import { parseAdminApiKeys } from "./api-auth.ts";
import type { Principal } from "./principal-lookup.ts";
import { createPrincipalsApp } from "./principals-api.ts";

const KEY = "admin-key";
const headers = { Authorization: `Bearer ${KEY}` };

const users: Principal[] = [
  {
    id: "m1",
    type: "user",
    email: "owner@acme.test",
    accountId: "acc1",
    role: "owner",
  },
  {
    id: "m2",
    type: "user",
    email: "member@acme.test",
    accountId: "acc1",
    role: "member",
  },
  {
    id: "m3",
    type: "user",
    email: "admin@acme.test",
    accountId: null,
    role: null,
  },
];

function build() {
  return createPrincipalsApp({
    lookup: {
      resolveMany: async (ids: string[]) => ({
        principals: users.filter((u) => ids.includes(u.id)),
        notFound: ids.filter((i) => !users.some((u) => u.id === i)),
      }),
      findIdByEmail: async (email: string) =>
        users.find((u) => u.email === email) ?? null,
    },
    sessionSecret: "principals-smoke-secret-32-bytes!",
    adminApiKeys: parseAdminApiKeys(`admin:${KEY}:*`),
    agentTokenService: { validate: async () => null } as never,
  });
}

describe("GET /principals/by-email account fields", () => {
  it.each([
    ["owner@acme.test", "acc1", "owner"],
    ["member@acme.test", "acc1", "member"],
    ["admin@acme.test", null, null],
  ])("%s -> accountId %p, role %p", async (email, accountId, role) => {
    const res = await build().request(
      `/principals/by-email?email=${encodeURIComponent(email)}`,
      { headers },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.id).toBeDefined();
    expect(body.type).toBe("user");
    expect(body.email).toBe(email);
    expect(body.accountId).toBe(accountId);
    expect(body.role).toBe(role);
  });

  it("unknown email is still 404", async () => {
    const res = await build().request(
      "/principals/by-email?email=nobody@acme.test",
      { headers },
    );
    expect(res.status).toBe(404);
  });
});

describe("POST /principals/lookup account fields", () => {
  it("includes accountId and role per user", async () => {
    const res = await build().request("/principals/lookup", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ ids: ["m1", "m2", "m3", "zz"] }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      principals: users,
      notFound: ["zz"],
    });
  });
});
