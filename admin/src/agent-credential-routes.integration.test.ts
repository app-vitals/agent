/**
 * admin/src/agent-credential-routes.integration.test.ts
 * Per-agent credential routes against a real PostgreSQL DB with real
 * AES-256-GCM crypto: CRUD over the admin API (masked reads, encrypted at
 * rest, unknown fields 422) and the auth matrix of
 * GET /agents/{id}/credential-routes/resolved.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentService } from "./agents.ts";
import { createAdminApp, parseAdminApiKeys } from "./agents-api.ts";
import { storeLiteralRoute } from "./credential-routes.fixtures.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const ADMIN_KEY = "routes-admin-key";
const SECRET = "sk-test-super-secret-value";
const ENV_SECRET = "env-test-secret-value";

describeOrSkip("agent credential routes", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createAdminApp>;
  let agentId: string;
  let otherAgentId: string;
  let runtimeKey: string;
  let toolsKey: string;
  let otherRuntimeKey: string;

  const call = (
    token: string | null,
    method: string,
    path: string,
    body?: unknown,
  ) =>
    app.request(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const crypto = makeTokenCrypto(KEY);
    const tokens = new AgentTokenService(prisma);
    const envs = new AgentEnvService(prisma, crypto);
    agentId = (
      await prisma.agent.create({
        data: { accountId: await defaultAccountId(prisma), name: "Route A" },
      })
    ).id;
    otherAgentId = (
      await prisma.agent.create({
        data: { accountId: await defaultAccountId(prisma), name: "Route B" },
      })
    ).id;
    runtimeKey = (await tokens.create(agentId, "rt", "runtime")).rawToken;
    toolsKey = (await tokens.create(agentId, "tl", "tools")).rawToken;
    otherRuntimeKey = (await tokens.create(otherAgentId, "rt", "runtime"))
      .rawToken;
    // GROQ_API_KEY lives in the runtime credential record only; a bundle copy
    // is ignored.
    const runtimeRecord = new AgentRuntimeCredentialService(prisma, crypto);
    await runtimeRecord.set(agentId, { GROQ_API_KEY: ENV_SECRET });
    await envs.upsert(agentId, { GROQ_API_KEY: "bundle-ignored-value" });
    app = createAdminApp({
      agentService: new AgentService(prisma),
      agentEnvService: envs,
      agentTokenService: tokens,
      agentCredentialRouteService: new AgentCredentialRouteService(
        prisma,
        crypto,
        undefined,
        envs,
        undefined,
        runtimeRecord,
      ),
      sessionSecret: SESSION_SECRET,
      adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_KEY}:*`),
      agentMemberService: {
        exists: async () => false,
        listByEmail: async () => [],
      },
    } as never);
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({
      where: { id: { in: [agentId, otherAgentId] } },
    });
    await prisma.$disconnect();
  });

  const base = () => `/agents/${agentId}/credential-routes`;
  const literalBody = {
    name: "widgets-api",
    kind: "http" as const,
    upstream: "https://api.example.com",
    credentialSource: "literal",
    credentialValue: SECRET,
    policy: { methods: ["get"], paths: ["/v1/**"] },
  };
  const envBody = {
    name: "env-api",
    kind: "http",
    upstream: "https://env.example.com",
    credentialSource: "platform:groq",
    policy: { methods: ["GET", "POST"], paths: ["/a"] },
  };
  const create = (body: unknown = literalBody) =>
    call(ADMIN_KEY, "POST", base(), body);
  const seedLiteral = () =>
    storeLiteralRoute(prisma, makeTokenCrypto(KEY), agentId, literalBody);

  it("refuses a new literal with a 422 and stores nothing", async () => {
    const res = await create();
    expect(res.status).toBe(422);
    expect(await res.text()).not.toContain(SECRET);
    expect(
      await prisma.agentCredentialRoute.count({ where: { agentId } }),
    ).toBe(0);
  });

  it("encrypts a stored literal at rest and masks it on every read", async () => {
    const route = await seedLiteral();
    expect(route.policy).toEqual({ methods: ["GET"], paths: ["/v1/**"] });
    const row = await prisma.agentCredentialRoute.findUniqueOrThrow({
      where: { id: route.id },
    });
    expect(row.literalEncrypted).toEqual(expect.any(String));
    expect(row.literalEncrypted).not.toContain(SECRET);
    expect(JSON.stringify(row)).not.toContain(SECRET);

    const list = await call(ADMIN_KEY, "GET", base());
    expect(list.status).toBe(200);
    const text = await list.text();
    expect(text).not.toContain(SECRET);
    expect(text).toContain("***");
  });

  it("rejects the removed agent-env source with a 422 and stores nothing", async () => {
    const res = await create({
      ...envBody,
      credentialSource: "agent-env:WIDGETS_KEY",
    });
    expect(res.status).toBe(422);
    expect(await res.text()).not.toContain("WIDGETS_KEY");
    expect(
      await prisma.agentCredentialRoute.count({ where: { agentId } }),
    ).toBe(0);
  });

  it("returns no warnings on create or update", async () => {
    const created = await create(envBody);
    expect(created.status).toBe(201);
    const body = (await created.json()) as { route: { id: string } };
    expect(body).not.toHaveProperty("warnings");
    const patched = await call(
      ADMIN_KEY,
      "PATCH",
      `${base()}/${body.route.id}`,
      { enabled: true },
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).not.toHaveProperty("warnings");
  });

  it("answers 409 for a duplicate name and 422 for invalid or unknown fields", async () => {
    expect((await create(envBody)).status).toBe(201);
    expect((await create(envBody)).status).toBe(409);
    const unknown = await create({ ...envBody, token: SECRET });
    expect(unknown.status).toBe(422);
    expect(await unknown.text()).not.toContain(SECRET);
    // A kind outside the OpenAPI enum fails request-shape validation (400).
    expect((await create({ ...envBody, kind: "ssh" })).status).toBe(400);
    expect(
      (await create({ ...envBody, upstream: "ftp://x.example.com" })).status,
    ).toBe(422);
    expect(
      (await create({ ...envBody, policy: { methods: [], paths: ["/a"] } }))
        .status,
    ).toBe(422);
    expect(
      await prisma.agentCredentialRoute.count({ where: { agentId } }),
    ).toBe(1);
  });

  it("updates a stored literal, refuses a rotation and deletes; 404 across agents", async () => {
    const route = await seedLiteral();
    const rotated = await call(ADMIN_KEY, "PATCH", `${base()}/${route.id}`, {
      credentialValue: "rotated-value",
      enabled: true,
    });
    expect(rotated.status).toBe(422);
    expect(await rotated.text()).not.toContain("rotated-value");
    const updated = await call(ADMIN_KEY, "PATCH", `${base()}/${route.id}`, {
      enabled: true,
    });
    expect(updated.status).toBe(200);
    const unknown = await call(ADMIN_KEY, "PATCH", `${base()}/${route.id}`, {
      surprise: 1,
    });
    expect(unknown.status).toBe(422);
    const resolved = await call(runtimeKey, "GET", `${base()}/resolved`);
    const body = (await resolved.json()) as {
      routes: Array<{ name: string; credential: { value: string } }>;
    };
    expect(
      body.routes.find((r) => r.name === "widgets-api")?.credential.value,
    ).toBe(SECRET);

    expect(
      (
        await call(
          ADMIN_KEY,
          "DELETE",
          `/agents/${otherAgentId}/credential-routes/${route.id}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (await call(ADMIN_KEY, "DELETE", `${base()}/${route.id}`)).status,
    ).toBe(204);
    expect(
      (await call(ADMIN_KEY, "DELETE", `${base()}/${route.id}`)).status,
    ).toBe(404);
  });

  describe("resolved", () => {
    it("returns decrypted literal and platform values to the agent's runtime token only", async () => {
      await seedLiteral();
      await create(envBody);
      await create({ ...envBody, name: "off", enabled: false });
      const res = await call(runtimeKey, "GET", `${base()}/resolved`);
      expect(res.status).toBe(200);
      const { routes } = (await res.json()) as {
        routes: Array<{
          name: string;
          credential: { source: string; value: string | null };
        }>;
      };
      // gh is a generated platform route (on for every agent).
      expect(routes.map((r) => r.name)).toEqual([
        "env-api",
        "gh",
        "widgets-api",
      ]);
      expect(routes[0]?.credential).toEqual({
        source: "platform:groq",
        value: ENV_SECRET,
      });
      expect(routes[2]?.credential).toEqual({
        source: "literal",
        value: SECRET,
      });
    });

    it("is 403 for tools tokens, other agents' tokens, admin keys and anonymous callers", async () => {
      await seedLiteral();
      for (const key of [toolsKey, otherRuntimeKey, ADMIN_KEY]) {
        expect((await call(key, "GET", `${base()}/resolved`)).status).toBe(403);
      }
      expect((await call(null, "GET", `${base()}/resolved`)).status).toBe(401);
    });

    it("tools and runtime tokens cannot write; tools tokens can list masked", async () => {
      const route = await seedLiteral();
      for (const key of [toolsKey, runtimeKey]) {
        expect((await call(key, "POST", base(), envBody)).status).toBe(403);
        expect(
          (
            await call(key, "PATCH", `${base()}/${route.id}`, {
              enabled: false,
            })
          ).status,
        ).toBe(403);
        expect(
          (await call(key, "DELETE", `${base()}/${route.id}`)).status,
        ).toBe(403);
      }
      const list = await call(toolsKey, "GET", base());
      expect(list.status).toBe(200);
      expect(await list.text()).not.toContain(SECRET);
      expect(
        await prisma.agentCredentialRoute.count({ where: { agentId } }),
      ).toBe(1);
    });
  });

  describe("npm routes", () => {
    const npmBody = {
      name: "packages",
      kind: "npm" as const,
      upstream: "https://registry.example.com",
      credentialSource: "secret:PACKAGES_TOKEN",
      scopes: ["@example-scope"],
      policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
    };
    const idOf = async (res: Response) =>
      ((await res.json()) as { route: { id: string } }).route.id;
    const patch = (id: string, body: unknown) =>
      call(ADMIN_KEY, "PATCH", `${base()}/${id}`, body);

    it("serves a stored literal one with the private registry as upstream", async () => {
      await storeLiteralRoute(prisma, makeTokenCrypto(KEY), agentId, {
        ...npmBody,
        credentialSource: "literal",
        credentialValue: SECRET,
      });
      const res = await call(runtimeKey, "GET", `${base()}/resolved`);
      const { routes } = (await res.json()) as {
        routes: Record<string, unknown>[];
      };
      expect(routes.find((r) => r.name === "packages")).toMatchObject({
        kind: "npm",
        upstream: "https://registry.example.com/",
        scopes: ["@example-scope"],
        publicUpstream: "https://registry.npmjs.org/",
        credential: { source: "literal", value: SECRET },
      });
    });

    it("refuses writes in the policy", async () => {
      const res = await create({
        ...npmBody,
        policy: { methods: ["GET", "PUT"], paths: ["/**"] },
      });
      expect(res.status).toBe(422);
      expect(await res.text()).toContain("read-only");
    });

    it("refuses a second one, saying why", async () => {
      expect((await create(npmBody)).status).toBe(201);
      const res = await create({ ...npmBody, name: "more-packages" });
      expect(res.status).toBe(409);
      expect(await res.text()).toContain("only one");
    });

    it("refuses one of two concurrent creates", async () => {
      const results = await Promise.all(
        ["one", "two", "three"].map((name) => create({ ...npmBody, name })),
      );
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    });

    it("applies the limit to a kind change and to re-enabling", async () => {
      const first = await idOf(await create(npmBody));
      const http = (await seedLiteral()).id;
      const change = await patch(http, {
        kind: "npm",
        scopes: ["@other"],
        policy: npmBody.policy,
      });
      expect(change.status).toBe(409);

      expect((await patch(first, { enabled: false })).status).toBe(200);
      expect((await create({ ...npmBody, name: "second" })).status).toBe(201);
      expect((await patch(first, { enabled: true })).status).toBe(409);
    });

    it("allows a disabled second route", async () => {
      expect((await create(npmBody)).status).toBe(201);
      const res = await create({ ...npmBody, name: "spare", enabled: false });
      expect(res.status).toBe(201);
      expect((await patch(await idOf(res), { enabled: true })).status).toBe(
        409,
      );
    });

    it("keeps the npm settings on a partial update and drops them with the kind", async () => {
      const id = await idOf(
        await create({
          ...npmBody,
          publicUpstream: "https://public.example.org",
        }),
      );
      const kept = await patch(id, { scopes: ["@other"] });
      expect(await kept.json()).toMatchObject({
        route: {
          scopes: ["@other"],
          publicUpstream: "https://public.example.org/",
        },
      });
      const changed = await patch(id, { kind: "http" });
      expect(changed.status).toBe(200);
      const row = await prisma.agentCredentialRoute.findUniqueOrThrow({
        where: { id },
      });
      expect([row.scopes, row.publicUpstream]).toEqual([[], null]);
    });
  });
});
