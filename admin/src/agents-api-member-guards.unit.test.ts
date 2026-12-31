/**
 * Members and owners stay out of platform-admin-only fields on
 * PATCH /agents/{id}, and members cannot create agents. Fakes the services;
 * real auth middleware and handlers.
 */
import { describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import { createAdminApp } from "./agents-api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import type { CallerScope } from "./caller-scope.ts";

const SECRET = "test-session-secret-exactly-32-bytes!";
const AGENT = "agent-1";
const cookie = async (email: string, isAdmin = false) =>
  `admin_session=${await sign(
    {
      userId: `u-${email}`,
      email,
      isAdmin,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SECRET,
    "HS256",
  )}`;

const ADMIN_EMAIL = "admin@example.com";
const ADMIN_KEY = "admin-key-token";
const AGENT_KEY = "agent-key-token";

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

function build(opts: { selfHosted?: boolean; minted?: string[] } = {}) {
  return createAdminApp({
    agentService: {
      exists: async () => true,
      getDetail: async () => ({
        id: AGENT,
        accountId: "acc1",
        repos: [],
        selfHosted: opts.selfHosted === true,
      }),
    },
    agentTokenService: {
      validate: async () => null,
      create: async (
        agentId: string,
        label: string | undefined,
        kind: string,
      ) => {
        opts.minted?.push(kind);
        return {
          token: {
            id: "tok-1",
            agentId,
            label: label ?? null,
            kind,
            token: "hash",
            createdAt: new Date(),
            revokedAt: null,
          },
          rawToken: "raw",
        };
      },
    },
    sessionSecret: SECRET,
    adminApiKeys: parseAdminApiKeys(
      `root:${ADMIN_KEY}:*,own:${AGENT_KEY}:${AGENT}`,
    ),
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
  app = build(),
) =>
  app.request(path, {
    method,
    body: JSON.stringify(body),
    headers: {
      "Content-Type": "application/json",
      Cookie: await cookie(email, email === ADMIN_EMAIL),
    },
  });

describe("PATCH /agents/{id} admin-only fields", () => {
  const fields: [string, unknown][] = [
    ["accountId", "acc2"],
    ["specialty", "coding"],
    ["selfHosted", true],
    ["podServiceAccountName", "sa"],
    ["githubUsername", "someone"],
    ["trialExpiresAt", "2030-01-01T00:00:00Z"],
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

describe("POST /agents/{id}/tokens on a self-hosted agent", () => {
  const mint = async (email: string, kind?: "runtime" | "tools") => {
    const minted: string[] = [];
    const res = await send(
      email,
      "POST",
      `/agents/${AGENT}/tokens`,
      kind ? { kind } : {},
      build({ selfHosted: true, minted }),
    );
    return { status: res.status, minted };
  };

  it("a member gets 403 for a runtime token and nothing is minted", async () => {
    expect(await mint("member@example.com", "runtime")).toEqual({
      status: 403,
      minted: [],
    });
  });

  it("a member may mint a tools token, and an omitted kind is tools", async () => {
    expect(await mint("member@example.com", "tools")).toEqual({
      status: 201,
      minted: ["tools"],
    });
    expect(await mint("member@example.com")).toEqual({
      status: 201,
      minted: ["tools"],
    });
  });

  it("the account owner still gets a runtime token", async () => {
    expect(await mint("owner@example.com", "runtime")).toEqual({
      status: 201,
      minted: ["runtime"],
    });
    expect(await mint("owner@example.com")).toEqual({
      status: 201,
      minted: ["runtime"],
    });
  });

  it("a platform admin session gets a runtime token", async () => {
    for (const kind of ["runtime", undefined] as const) {
      expect(await mint("admin@example.com", kind)).toEqual({
        status: 201,
        minted: ["runtime"],
      });
    }
  });

  it("bearer callers without a session email get a runtime token", async () => {
    for (const key of [ADMIN_KEY, AGENT_KEY]) {
      const minted: string[] = [];
      const res = await build({ selfHosted: true, minted }).request(
        `/agents/${AGENT}/tokens`,
        { method: "POST", headers: { Authorization: `Bearer ${key}` } },
      );
      expect({ status: res.status, minted }).toEqual({
        status: 201,
        minted: ["runtime"],
      });
    }
  });
});
