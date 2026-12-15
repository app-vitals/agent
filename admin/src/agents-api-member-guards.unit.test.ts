/**
 * Members and owners stay out of platform-admin-only fields on
 * PATCH /agents/{id}, and members cannot create agents. Fakes the services;
 * real auth middleware and handlers.
 */
import { describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import { createAdminApp } from "./agents-api.ts";
import type { CallerScope } from "./caller-scope.ts";

const SECRET = "test-session-secret-exactly-32-bytes!";
const AGENT = "agent-1";
const cookie = async (email: string) =>
  `admin_session=${await sign(
    {
      userId: `u-${email}`,
      email,
      isAdmin: false,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SECRET,
    "HS256",
  )}`;

const SCOPES: Record<string, CallerScope> = {
  "member@example.com": {
    kind: "scoped",
    accountId: "acc1",
    agentIds: [AGENT],
    role: "member",
  },
  "owner@example.com": {
    kind: "scoped",
    accountId: "acc1",
    agentIds: [AGENT],
    role: "owner",
  },
};

function build() {
  return createAdminApp({
    agentService: {
      exists: async () => true,
      getDetail: async () => ({ id: AGENT, accountId: "acc1", repos: [] }),
    },
    agentTokenService: { validate: async () => null },
    sessionSecret: SECRET,
    agentMemberService: {
      exists: async () => false,
      listByEmail: async () => [],
    },
    callerScopeResolver: async (email: string): Promise<CallerScope> =>
      SCOPES[email] ?? { kind: "scoped", accountId: null, agentIds: [] },
  } as never);
}

const send = async (
  email: string,
  method: string,
  path: string,
  body: unknown,
) =>
  build().request(path, {
    method,
    body: JSON.stringify(body),
    headers: {
      "Content-Type": "application/json",
      Cookie: await cookie(email),
    },
  });

describe("PATCH /agents/{id} admin-only fields", () => {
  const fields: [string, unknown][] = [
    ["accountId", "acc2"],
    ["specialty", "coding"],
    ["selfHosted", true],
    ["podServiceAccountName", "sa"],
    ["githubUsername", "someone"],
  ];
  for (const email of ["member@example.com", "owner@example.com"]) {
    for (const [field, value] of fields) {
      it(`${email} gets 403 when setting ${field}`, async () => {
        const res = await send(email, "PATCH", `/agents/${AGENT}`, {
          [field]: value,
        });
        expect(res.status).toBe(403);
      });
    }
  }
});

describe("POST /agents", () => {
  it("a member gets 403", async () => {
    const res = await send("member@example.com", "POST", "/agents", {
      name: "New agent",
      specialty: "specialist",
    });
    expect(res.status).toBe(403);
  });
});
