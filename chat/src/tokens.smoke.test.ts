/**
 * chat/src/tokens.smoke.test.ts
 *
 * Smoke tests for token management routes (POST, GET, DELETE).
 * Tests token CRUD operations via in-process `app.request()`.
 *
 * Covers:
 *   - POST /tokens: create token returns 201 with rawToken (admin only)
 *   - GET /tokens: list tokens returns 200 array (admin only)
 *   - DELETE /tokens/:id: revoke token returns 200 (admin only)
 *   - 403 when agent token attempts token management
 */

import { describe, expect, it } from "bun:test";
import { createChatServiceApp } from "./app.ts";
import {
  fakeAgentTokenService,
  fakeMessageService,
  fakeThreadService,
} from "./test-support/test-fakes.ts";
import type { PrismaClient } from "./index.ts";
import {
  type ChatToken,
  ChatTokenService,
  type ChatTokenServiceLike,
} from "./token-service.ts";

// ─── Constants ────────────────────────────────────────────────────────────────

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";

// ─── Token fakes (kept local — need richer list/update behaviour) ─────────────

function fakeAdminTokenService(): ChatTokenServiceLike {
  return {
    async create(label?: string, agentId?: string) {
      return {
        token: {
          id: "tok-new",
          token: "hash-new",
          label: label ?? null,
          agentId: agentId ?? null,
          createdAt: new Date(),
          revokedAt: null,
        },
        rawToken: "raw-token-value",
      };
    },
    async validate(raw: string) {
      return raw === ADMIN_TOKEN ? { id: "tok-admin", agentId: null } : null;
    },
    async revoke(tokenId: string) {
      if (tokenId === "nonexistent") return null;
      return {
        id: tokenId,
        token: "hash",
        label: "old-label",
        agentId: null,
        createdAt: new Date(),
        revokedAt: new Date(),
      };
    },
    async list(): Promise<ChatToken[]> {
      return [
        {
          id: "tok-1",
          token: "hash-1",
          label: "ci",
          agentId: null,
          createdAt: new Date(),
          revokedAt: null,
        },
        {
          id: "tok-2",
          token: "hash-2",
          label: "prod-agent",
          agentId: "agent-prod",
          createdAt: new Date(),
          revokedAt: null,
        },
      ];
    },
    async update(tokenId: string, data: { label?: string; agentId?: string }) {
      if (tokenId === "nonexistent") return null;
      return {
        id: tokenId,
        token: "hash",
        label: data.label ?? "updated",
        agentId: data.agentId ?? null,
        createdAt: new Date(),
        revokedAt: null,
      };
    },
    async seed() {
      return 0;
    },
  };
}

function makeApp(tokenService: ChatTokenServiceLike) {
  return createChatServiceApp({
    tokenService,
    threadService: fakeThreadService(),
    messageService: fakeMessageService(),
  });
}

function auth(token: string = ADMIN_TOKEN) {
  return { Authorization: `Bearer ${token}` };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("POST /tokens", () => {
  it("returns 201 with rawToken (admin only)", async () => {
    const app = makeApp(fakeAdminTokenService());
    const res = await app.request("/tokens", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "my-token" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { rawToken: string; id: string };
    expect(typeof body.rawToken).toBe("string");
    expect(body.rawToken.length).toBeGreaterThan(0);
    expect(body.id).toBe("tok-new");
  });
});

describe("GET /tokens", () => {
  it("returns 200 with token array (admin only)", async () => {
    const app = makeApp(fakeAdminTokenService());
    const res = await app.request("/tokens", { headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ChatToken[];
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBe(2);
  });
});

describe("DELETE /tokens/:id", () => {
  it("returns 200 on successful revocation", async () => {
    const app = makeApp(fakeAdminTokenService());
    const res = await app.request("/tokens/tok-1", {
      method: "DELETE",
      headers: auth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ChatToken;
    expect(body.id).toBe("tok-1");
    expect(body.revokedAt).toBeTruthy();
  });

  it("returns 404 when token does not exist", async () => {
    const app = makeApp(fakeAdminTokenService());
    const res = await app.request("/tokens/nonexistent", {
      method: "DELETE",
      headers: auth(),
    });
    expect(res.status).toBe(404);
  });
});

describe("agent token attempting token management", () => {
  it("returns 403 on POST /tokens with agent token", async () => {
    const app = makeApp(fakeAgentTokenService(AGENT_TOKEN));
    const res = await app.request("/tokens", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
  });

  it("returns 403 on GET /tokens with agent token", async () => {
    const app = makeApp(fakeAgentTokenService(AGENT_TOKEN));
    const res = await app.request("/tokens", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(res.status).toBe(403);
  });
});

describe("token routes — 401 and remaining 403/404 paths", () => {
  const routes: Array<[string, string]> = [
    ["GET", "/tokens"],
    ["POST", "/tokens"],
    ["PATCH", "/tokens/tok-1"],
    ["DELETE", "/tokens/tok-1"],
  ];

  for (const [method, path] of routes) {
    it(`${method} ${path} returns 401 without a bearer token`, async () => {
      const app = makeApp(fakeAdminTokenService());
      const res = await app.request(path, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" || method === "DELETE" ? undefined : "{}",
      });
      expect(res.status).toBe(401);
    });

    it(`${method} ${path} returns 401 with an invalid bearer token`, async () => {
      const app = makeApp(fakeAdminTokenService());
      const res = await app.request(path, {
        method,
        headers: { ...auth("wrong-token"), "content-type": "application/json" },
        body: method === "GET" || method === "DELETE" ? undefined : "{}",
      });
      expect(res.status).toBe(401);
    });

    it(`${method} ${path} returns 403 with an agent token`, async () => {
      const app = makeApp(fakeAgentTokenService(AGENT_TOKEN));
      const res = await app.request(path, {
        method,
        headers: { ...auth(AGENT_TOKEN), "content-type": "application/json" },
        body: method === "GET" || method === "DELETE" ? undefined : "{}",
      });
      expect(res.status).toBe(403);
    });
  }
});

describe("PATCH /tokens/:id", () => {
  it("returns 200 with updated token for admin", async () => {
    const app = makeApp(fakeAdminTokenService());
    const res = await app.request("/tokens/tok-1", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "renamed" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ChatToken;
    expect(body.label).toBe("renamed");
  });

  it("returns 404 when token does not exist", async () => {
    const app = makeApp(fakeAdminTokenService());
    const res = await app.request("/tokens/nonexistent", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "x" }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 400 when the token is revoked", async () => {
    const svc = fakeAdminTokenService();
    svc.update = async () => {
      throw Object.assign(new Error("revoked"), { code: "REVOKED" });
    };
    const res = await makeApp(svc).request("/tokens/tok-1", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "x" }),
    });
    expect(res.status).toBe(400);
  });
});

// ─── Body handling (real ChatTokenService over an in-memory store) ────────────

/** The real service over a one-row store, so update semantics are not faked. */
function storedTokenApp() {
  const row: ChatToken = {
    id: "tok-1",
    token: "hash-1",
    label: "original",
    agentId: "agent-1",
    createdAt: new Date(),
    revokedAt: null,
  };
  const writes: unknown[] = [];
  const prisma = {
    chatToken: {
      async findUnique() {
        return { ...row };
      },
      async create({ data }: { data: Partial<ChatToken> }) {
        writes.push(data);
        return { ...row, ...data };
      },
      async update({ data }: { data: Partial<ChatToken> }) {
        writes.push(data);
        return Object.assign(row, data);
      },
    },
  } as unknown as PrismaClient;
  const service = new ChatTokenService(prisma);
  service.validate = async () => ({ id: "tok-admin", agentId: null });
  return { app: makeApp(service), row, writes };
}

const CONTENT_TYPES: Array<[string, Record<string, string>]> = [
  ["with a JSON content-type", { "content-type": "application/json" }],
  ["without a content-type", {}],
];

/** Sends bytes, so no content-type is filled in for the caller. */
function send(
  app: ReturnType<typeof makeApp>,
  method: "POST" | "PATCH",
  headers: Record<string, string>,
  body: string,
) {
  const path = method === "POST" ? "/tokens" : "/tokens/tok-1";
  return app.request(path, {
    method,
    headers: { ...auth(), ...headers },
    body: new TextEncoder().encode(body),
  });
}

describe("PATCH /tokens/:id changes only the sent fields", () => {
  it("leaves agentId unchanged on a label-only update", async () => {
    const { app } = storedTokenApp();
    const res = await send(
      app,
      "PATCH",
      { "content-type": "application/json" },
      JSON.stringify({ label: "renamed" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      label: "renamed",
      agentId: "agent-1",
    });
  });

  it("leaves label unchanged on an agentId-only update", async () => {
    const { app } = storedTokenApp();
    const res = await send(
      app,
      "PATCH",
      { "content-type": "application/json" },
      JSON.stringify({ agentId: "agent-2" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      label: "original",
      agentId: "agent-2",
    });
  });

  it("changes nothing when there is no body", async () => {
    const { app, row } = storedTokenApp();
    const res = await app.request("/tokens/tok-1", {
      method: "PATCH",
      headers: auth(),
    });
    expect(res.status).toBe(200);
    expect(row).toMatchObject({ label: "original", agentId: "agent-1" });
  });
});

const BAD_BODIES: Array<[string, string]> = [
  ["malformed JSON", '{"agentId":'],
  ["an array", "[]"],
  ["a JSON null", "null"],
  ["a JSON string", '"agent-2"'],
  ["a null agentId", '{"agentId":null}'],
  ["a numeric agentId", '{"agentId":7}'],
  ["an object agentId", '{"agentId":{}}'],
  ["an empty agentId", '{"agentId":""}'],
];

for (const method of ["POST", "PATCH"] as const) {
  describe(`${method} token body validation`, () => {
    for (const [typeName, headers] of CONTENT_TYPES) {
      for (const [bodyName, body] of BAD_BODIES) {
        it(`returns 400 and writes nothing for ${bodyName} ${typeName}`, async () => {
          const { app, writes } = storedTokenApp();
          const res = await send(app, method, headers, body);
          expect(res.status).toBe(400);
          expect(writes).toEqual([]);
        });
      }
    }

    it("writes nothing for a valid body without a content-type", async () => {
      const { app, writes } = storedTokenApp();
      const res = await send(app, method, {}, '{"agentId":"agent-2"}');
      expect(res.status).toBe(415);
      expect(writes).toEqual([]);
    });
  });
}

describe("POST /tokens with an empty body", () => {
  it("creates an unlabeled admin token", async () => {
    const { app, writes } = storedTokenApp();
    const res = await send(app, "POST", {}, "");
    expect(res.status).toBe(201);
    expect(writes).toEqual([
      expect.objectContaining({ label: null, agentId: null }),
    ]);
  });
});

describe("POST /tokens with a label and agentId", () => {
  it("creates a token scoped to that agent", async () => {
    const { app, writes } = storedTokenApp();
    const res = await send(
      app,
      "POST",
      { "content-type": "application/json" },
      JSON.stringify({ label: "ci", agentId: "agent-2" }),
    );
    expect(res.status).toBe(201);
    expect(writes).toEqual([
      expect.objectContaining({ label: "ci", agentId: "agent-2" }),
    ]);
  });
});
