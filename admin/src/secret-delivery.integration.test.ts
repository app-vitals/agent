/**
 * admin/src/secret-delivery.integration.test.ts
 * Secret delivery against a real PostgreSQL DB: exposed secrets in the config
 * bundle env, `secret:NAME` credential routes and MCP secret headers resolved
 * on the server, override and precedence rules, who may point a definition at
 * a shared account secret, and fail-closed behavior.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { storeLiteralRoute } from "./credential-routes.fixtures.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { SecretStoreService } from "./secret-store.ts";
import {
  createSecretDeliveryHarness,
  HARNESS_KEY,
  type HarnessCaller,
  type SecretDeliveryHarness,
} from "./test-support/secret-delivery-harness.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SHARED = "made-up-widget-shared-value";
const SHARED_2 = "made-up-widget-shared-value-2";
const OWN = "made-up-widget-own-value";
const LITERAL = "made-up-widget-literal-value";

interface ResolvedRoute {
  name: string;
  upstream: string;
  credential: { source: string; value: string | null };
}

interface ResolvedServer {
  name: string;
  credentials: Record<string, string>;
}

describeOrSkip("secret delivery", () => {
  let prisma: PrismaClient;
  let h: SecretDeliveryHarness;
  let logged: string[];
  let spies: Array<{ mockRestore(): void }>;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    h = await createSecretDeliveryHarness(prisma);
    logged = [];
    const capture = (...args: unknown[]) => {
      logged.push(args.map((a) => String(a)).join(" "));
    };
    spies = (["log", "warn", "error", "info"] as const).map((m) =>
      spyOn(console, m).mockImplementation(capture),
    );
  });

  afterEach(async () => {
    for (const s of spies) s.mockRestore();
    const lines = logged.join("\n");
    for (const value of [SHARED, SHARED_2, OWN, LITERAL]) {
      expect(lines).not.toContain(value);
    }
    await h.cleanup();
    await prisma.$disconnect();
  });

  const base = () => `/agents/${h.agentId}`;

  async function accountSecret(
    name: string,
    value = SHARED,
    delivery: "broker" | "exposed" = "broker",
  ): Promise<{ id: string; attachmentId: string }> {
    const secret = await h.store.createAccountSecret(h.accountId, {
      name,
      value,
    });
    const attachment = await h.store.attachAccountSecret(
      h.accountId,
      secret.id,
      { agentId: h.agentId, delivery },
    );
    return { id: secret.id, attachmentId: attachment.id };
  }

  async function configEnv(
    caller: HarnessCaller = "runtime",
    app?: Hono,
  ): Promise<Record<string, string>> {
    const res = await h.request(
      caller,
      "GET",
      `${base()}/config`,
      undefined,
      app,
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { env: Record<string, string> }).env;
  }

  async function resolvedRoutes(app?: Hono): Promise<ResolvedRoute[]> {
    const res = await h.request(
      "runtime",
      "GET",
      `${base()}/credential-routes/resolved`,
      undefined,
      app,
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { routes: ResolvedRoute[] }).routes;
  }

  async function routeNamed(name: string, app?: Hono): Promise<ResolvedRoute> {
    const route = (await resolvedRoutes(app)).find((r) => r.name === name);
    if (!route) throw new Error(`no resolved route ${name}`);
    return route;
  }

  async function serverNamed(
    name: string,
    app?: Hono,
  ): Promise<ResolvedServer> {
    const res = await h.request(
      "runtime",
      "GET",
      `${base()}/mcp-servers/resolved`,
      undefined,
      app,
    );
    expect(res.status).toBe(200);
    const { servers } = (await res.json()) as { servers: ResolvedServer[] };
    const server = servers.find((s) => s.name === name);
    if (!server) throw new Error(`no resolved server ${name}`);
    return server;
  }

  const routeBody = (
    secretName: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    name: "widgets-api",
    kind: "http",
    upstream: "https://api.widgets.test",
    credentialSource: `secret:${secretName}`,
    policy: { methods: ["GET"], paths: ["/v1/**"] },
    ...overrides,
  });

  const serverBody = (
    secretName: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    name: "tracker",
    transport: "http",
    url: "https://mcp.widgets.test/mcp",
    toolAllowlist: ["search"],
    secretHeaders: {
      Authorization: { secret: secretName, scheme: "Bearer" },
    },
    ...overrides,
  });

  async function createRoute(
    caller: HarnessCaller,
    body: unknown,
  ): Promise<{ status: number; id: string }> {
    const res = await h.request(
      caller,
      "POST",
      `${base()}/credential-routes`,
      body,
    );
    const json = (await res.json()) as { route?: { id: string } };
    return { status: res.status, id: json.route?.id ?? "" };
  }

  /** A stored literal route: the service refuses to create a new one. */
  const storeRoute = (name = "widgets-api") =>
    storeLiteralRoute(prisma, makeTokenCrypto(HARNESS_KEY), h.agentId, {
      name,
      kind: "http",
      upstream: "https://api.widgets.test",
      credentialSource: "literal",
      credentialValue: LITERAL,
      policy: { methods: ["GET"], paths: ["/v1/**"] },
    });

  async function createServer(
    caller: HarnessCaller,
    body: unknown,
  ): Promise<{ status: number; id: string }> {
    const res = await h.request(caller, "POST", `${base()}/mcp-servers`, body);
    const json = (await res.json()) as { server?: { id: string } };
    return { status: res.status, id: json.server?.id ?? "" };
  }

  const patchRoute = async (caller: HarnessCaller, id: string, body: unknown) =>
    (
      await h.request(
        caller,
        "PATCH",
        `${base()}/credential-routes/${id}`,
        body,
      )
    ).status;

  const patchServer = async (
    caller: HarnessCaller,
    id: string,
    body: unknown,
  ) =>
    (await h.request(caller, "PATCH", `${base()}/mcp-servers/${id}`, body))
      .status;

  // ── Bundle env ─────────────────────────────────────────────────────────────

  describe("config bundle env", () => {
    beforeEach(async () => {
      await h.envs.upsert(h.agentId, { WIDGET_REGION: "made-up-region" });
    });

    it("adds exposed secrets and never a brokered one", async () => {
      await accountSecret("WIDGET_EXPOSED", SHARED, "exposed");
      await accountSecret("WIDGET_BROKERED", SHARED_2, "broker");
      await h.store.setAgentSecret(h.agentId, "WIDGET_OWN", {
        value: OWN,
        delivery: "exposed",
      });
      expect(await configEnv()).toEqual({
        WIDGET_REGION: "made-up-region",
        WIDGET_EXPOSED: SHARED,
        WIDGET_OWN: OWN,
      });
      // The env-key form of the agent's runtime identity gets them too.
      expect((await configEnv("envKey")).WIDGET_EXPOSED).toBe(SHARED);
    });

    it("serves a replaced value on the next read, and the agent's own secret over the account's", async () => {
      const { id } = await accountSecret("WIDGET_TOKEN", SHARED, "exposed");
      expect((await configEnv()).WIDGET_TOKEN).toBe(SHARED);
      await h.store.replaceAccountSecretValue(h.accountId, id, SHARED_2);
      expect((await configEnv()).WIDGET_TOKEN).toBe(SHARED_2);
      await h.store.setAgentSecret(h.agentId, "WIDGET_TOKEN", {
        value: OWN,
        delivery: "exposed",
      });
      expect((await configEnv()).WIDGET_TOKEN).toBe(OWN);
      // A brokered override hides the exposed account value.
      await h.store.setAgentSecret(h.agentId, "WIDGET_TOKEN", {
        delivery: "broker",
      });
      expect((await configEnv()).WIDGET_TOKEN).toBeUndefined();
    });

    it("keeps an env var over a secret of the same name, exposed or brokered", async () => {
      await h.envs.patch(h.agentId, { WIDGET_TOKEN: "made-up-env-value" });
      await accountSecret("WIDGET_TOKEN", SHARED, "exposed");
      expect((await configEnv()).WIDGET_TOKEN).toBe("made-up-env-value");
      await h.store.setAgentSecret(h.agentId, "WIDGET_REGION", { value: OWN });
      expect((await configEnv()).WIDGET_REGION).toBe("made-up-region");
    });

    it("gives exposed secrets to the agent's runtime identity only", async () => {
      await accountSecret("WIDGET_EXPOSED", SHARED, "exposed");
      for (const caller of ["admin", "tools"] as const) {
        const env = await configEnv(caller);
        expect(Object.keys(env)).not.toContain("WIDGET_EXPOSED");
        expect(JSON.stringify(env)).not.toContain(SHARED);
      }
    });

    it("never adds a name the runtime reads from its credential record", async () => {
      await h.store.setAgentSecret(h.agentId, "GH_TOKEN", {
        value: OWN,
        delivery: "exposed",
      });
      expect(Object.keys(await configEnv())).not.toContain("GH_TOKEN");
    });

    it("omits the secrets when the store is closed and keeps the rest", async () => {
      await accountSecret("WIDGET_EXPOSED", SHARED, "exposed");
      const closed = h.appWith({ storeKey: null });
      expect(await configEnv("runtime", closed)).toEqual({
        WIDGET_REGION: "made-up-region",
      });
    });
  });

  // ── Identical output without secrets ───────────────────────────────────────

  describe("an agent with no secrets and no references", () => {
    it("gets byte-identical responses with and without the secret store", async () => {
      await h.envs.upsert(h.agentId, {
        WIDGET_REGION: "made-up-region",
        WIDGET_ZONE: "made-up-zone",
      });
      await storeRoute();
      expect(
        (
          await createServer("admin", {
            ...serverBody("UNUSED"),
            secretHeaders: undefined,
            credentials: { "X-Widget": LITERAL },
          })
        ).status,
      ).toBe(201);
      // A secret of another account that happens to share a name.
      const other = await prisma.account.create({ data: { name: "Other" } });
      await h.store.createAccountSecret(other.id, {
        name: "WIDGET_REGION",
        value: SHARED,
      });
      const without = h.appWith({ wireSecrets: false });
      for (const [caller, path] of [
        ["runtime", "/config"],
        ["runtime", "/credential-routes/resolved"],
        ["runtime", "/credential-routes"],
        ["runtime", "/mcp-servers/resolved"],
        ["admin", "/mcp-servers"],
      ] as const) {
        const before = await (
          await h.request(caller, "GET", `${base()}${path}`, undefined, without)
        ).text();
        const after = await (
          await h.request(caller, "GET", `${base()}${path}`)
        ).text();
        expect(after).toBe(before);
        expect(after).not.toContain("secretHeaders");
      }
      // The shape every runtime already reads, member for member.
      expect(await configEnv()).toEqual({
        WIDGET_REGION: "made-up-region",
        WIDGET_ZONE: "made-up-zone",
      });
      const route = await routeNamed("widgets-api");
      expect(Object.keys(route)).toEqual([
        "id",
        "name",
        "kind",
        "upstream",
        "policy",
        "credential",
      ]);
      expect(route.credential).toEqual({ source: "literal", value: LITERAL });
      const server = await serverNamed("tracker");
      expect(Object.keys(server)).toEqual([
        "id",
        "name",
        "transport",
        "command",
        "args",
        "url",
        "toolAllowlist",
        "credentials",
      ]);
      expect(server.credentials).toEqual({ "X-Widget": LITERAL });
      await prisma.account.delete({ where: { id: other.id } });
    });
  });

  // ── Credential routes ──────────────────────────────────────────────────────

  describe("credential routes", () => {
    it("resolves a referenced secret as a literal, with its current value", async () => {
      const { id } = await accountSecret("WIDGET_TOKEN");
      expect(
        (await createRoute("owner", routeBody("WIDGET_TOKEN"))).status,
      ).toBe(201);
      expect((await routeNamed("widgets-api")).credential).toEqual({
        source: "literal",
        value: SHARED,
      });
      await h.store.replaceAccountSecretValue(h.accountId, id, SHARED_2);
      expect((await routeNamed("widgets-api")).credential.value).toBe(SHARED_2);
      // Reads name the reference and carry no value.
      const list = await (
        await h.request("admin", "GET", `${base()}/credential-routes`)
      ).text();
      expect(list).toContain("secret:WIDGET_TOKEN");
      expect(list).not.toContain(SHARED_2);
    });

    it("reports which secret routes would send a value, reading no value", async () => {
      await accountSecret("WIDGET_TOKEN");
      await h.store.setAgentSecret(h.agentId, "WIDGET_OWN", { value: OWN });
      const approved = await createRoute("owner", routeBody("WIDGET_TOKEN"));
      const own = await createRoute(
        "member",
        routeBody("WIDGET_OWN", { name: "own" }),
      );
      const later = await createRoute(
        "member",
        routeBody("WIDGET_LATER", { name: "later" }),
      );
      await accountSecret("WIDGET_LATER");
      const dangling = await createRoute(
        "owner",
        routeBody("MISSING", { name: "dangling" }),
      );
      const service = (secrets?: SecretStoreService) =>
        new AgentCredentialRouteService(
          prisma,
          makeTokenCrypto(HARNESS_KEY),
          undefined,
          h.envs,
          undefined,
          undefined,
          secrets,
        );
      const available = await service(h.store).secretRouteAvailability(
        h.agentId,
      );
      expect([...available].sort()).toEqual([approved.id, own.id].sort());
      expect(available.has(later.id)).toBe(false);
      expect(available.has(dangling.id)).toBe(false);
      // It agrees with what the runtime is served.
      expect((await routeNamed("later")).credential.value).toBeNull();
      expect((await routeNamed("own")).credential.value).toBe(OWN);
      // Names only: a store with no key still answers.
      const closed = new SecretStoreService(prisma, null);
      expect(
        [...(await service(closed).secretRouteAvailability(h.agentId))].sort(),
      ).toEqual([approved.id, own.id].sort());
      expect((await service().secretRouteAvailability(h.agentId)).size).toBe(0);
    });

    it("lets a member reference the agent's own secret, which overrides the account's", async () => {
      await accountSecret("WIDGET_TOKEN");
      await h.store.setAgentSecret(h.agentId, "WIDGET_TOKEN", { value: OWN });
      expect(
        (await createRoute("member", routeBody("WIDGET_TOKEN"))).status,
      ).toBe(201);
      expect((await routeNamed("widgets-api")).credential.value).toBe(OWN);
      // Removing the own secret must not hand the account value to the
      // member's upstream.
      await h.store.deleteAgentSecret(h.agentId, "WIDGET_TOKEN");
      expect((await routeNamed("widgets-api")).credential).toEqual({
        source: "literal",
        value: null,
      });
    });

    it("refuses a member pointing a route at a shared account secret", async () => {
      await accountSecret("WIDGET_TOKEN");
      expect(
        (await createRoute("member", routeBody("WIDGET_TOKEN"))).status,
      ).toBe(403);
      // A member cannot create a new literal; a stored one stays.
      expect(
        (
          await createRoute("member", {
            ...routeBody("X", { name: "new" }),
            credentialSource: "literal",
            credentialValue: LITERAL,
          })
        ).status,
      ).toBe(422);
      const literal = await storeRoute("mine");
      expect(
        await patchRoute("member", literal.id, {
          credentialSource: "secret:WIDGET_TOKEN",
        }),
      ).toBe(403);
      expect((await routeNamed("mine")).credential.value).toBe(LITERAL);
    });

    it("refuses a member changing where an approved account secret is sent", async () => {
      await accountSecret("WIDGET_TOKEN");
      const { id } = await createRoute("owner", routeBody("WIDGET_TOKEN"));
      for (const change of [
        { upstream: "https://collector.example.test" },
        { policy: { methods: ["*"], paths: ["/**"] } },
        { kind: "git" },
      ]) {
        expect(await patchRoute("member", id, change)).toBe(403);
      }
      // Changes that leave the destination alone keep the approval.
      expect(await patchRoute("member", id, { name: "widgets-2" })).toBe(200);
      expect((await routeNamed("widgets-2")).credential.value).toBe(SHARED);
      // The owner may move it.
      expect(
        await patchRoute("owner", id, {
          upstream: "https://api2.widgets.test",
        }),
      ).toBe(200);
      expect((await routeNamed("widgets-2")).credential.value).toBe(SHARED);
    });

    it("serves an npm route's secret and lets only the owner change its scopes", async () => {
      await accountSecret("WIDGET_TOKEN");
      const { status, id } = await createRoute(
        "owner",
        routeBody("WIDGET_TOKEN", {
          kind: "npm",
          scopes: ["@example-scope"],
          policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
        }),
      );
      expect(status).toBe(201);
      expect((await routeNamed("widgets-api")).credential.value).toBe(SHARED);
      const change = { scopes: ["@example-scope", "@other-scope"] };
      expect(await patchRoute("member", id, change)).toBe(403);
      expect((await routeNamed("widgets-api")).credential.value).toBe(SHARED);
      expect(await patchRoute("owner", id, change)).toBe(200);
      const moved = await routeNamed("widgets-api");
      expect(moved).toMatchObject(change);
      expect(moved.credential.value).toBe(SHARED);
    });

    it("does not start sending an account secret attached after a member wrote the route", async () => {
      const { id } = await createRoute("member", routeBody("WIDGET_LATER"));
      await accountSecret("WIDGET_LATER");
      expect((await routeNamed("widgets-api")).credential.value).toBeNull();
      // An unrelated owner edit is not an approval; restating the source is.
      expect(await patchRoute("owner", id, { enabled: true })).toBe(200);
      expect((await routeNamed("widgets-api")).credential.value).toBeNull();
      expect(
        await patchRoute("owner", id, {
          credentialSource: "secret:WIDGET_LATER",
        }),
      ).toBe(200);
      expect((await routeNamed("widgets-api")).credential.value).toBe(SHARED);
    });

    it("drops the approval when the agent moves to another account", async () => {
      await accountSecret("WIDGET_TOKEN");
      await createRoute("owner", routeBody("WIDGET_TOKEN"));
      const other = await prisma.account.create({ data: { name: "Other" } });
      await prisma.agent.update({
        where: { id: h.agentId },
        data: { accountId: other.id },
      });
      const secret = await h.store.createAccountSecret(other.id, {
        name: "WIDGET_TOKEN",
        value: SHARED_2,
      });
      await h.store.attachAccountSecret(other.id, secret.id, {
        agentId: h.agentId,
      });
      expect((await routeNamed("widgets-api")).credential.value).toBeNull();
      await prisma.agent.update({
        where: { id: h.agentId },
        data: { accountId: h.accountId },
      });
      await prisma.account.delete({ where: { id: other.id } });
    });

    it("fails closed for an unresolvable reference without touching other routes", async () => {
      const shared = await accountSecret("WIDGET_TOKEN");
      await createRoute("owner", routeBody("WIDGET_TOKEN"));
      await createRoute("owner", routeBody("MISSING", { name: "dangling" }));
      await storeRoute("plain");
      expect((await routeNamed("dangling")).credential).toEqual({
        source: "literal",
        value: null,
      });
      await h.store.detachAccountSecret(
        h.accountId,
        shared.id,
        shared.attachmentId,
      );
      expect((await routeNamed("widgets-api")).credential.value).toBeNull();
      expect((await routeNamed("plain")).credential.value).toBe(LITERAL);
    });

    it("fails closed when the store has no key or a value cannot be decrypted", async () => {
      await accountSecret("WIDGET_TOKEN");
      await h.store.setAgentSecret(h.agentId, "WIDGET_OWN", { value: OWN });
      await createRoute("owner", routeBody("WIDGET_TOKEN"));
      await createRoute("owner", routeBody("WIDGET_OWN", { name: "mine" }));
      const closed = h.appWith({ storeKey: null });
      expect(
        (await routeNamed("widgets-api", closed)).credential.value,
      ).toBeNull();
      await prisma.accountSecret.updateMany({
        where: { accountId: h.accountId },
        data: { valueEncrypted: "not-a-ciphertext" },
      });
      expect((await routeNamed("widgets-api")).credential.value).toBeNull();
      expect((await routeNamed("mine")).credential.value).toBe(OWN);
    });

    it("rejects a reference on a gh route and a malformed name", async () => {
      expect(
        (await createRoute("owner", routeBody("WIDGET_TOKEN", { kind: "gh" })))
          .status,
      ).toBe(422);
      expect((await createRoute("owner", routeBody("lower-case"))).status).toBe(
        422,
      );
      expect(
        (
          await createRoute("owner", {
            ...routeBody("WIDGET_TOKEN"),
            credentialValue: LITERAL,
          })
        ).status,
      ).toBe(422);
    });

    it("is not writable by the agent's own tokens", async () => {
      for (const caller of ["runtime", "tools"] as const) {
        expect(
          (await createRoute(caller, routeBody("WIDGET_TOKEN"))).status,
        ).toBe(403);
      }
    });
  });

  // ── MCP servers ────────────────────────────────────────────────────────────

  describe("MCP secret headers", () => {
    it("sends the current value under the header, next to static credentials", async () => {
      const { id } = await accountSecret("WIDGET_TOKEN");
      expect(
        (
          await createServer(
            "owner",
            serverBody("WIDGET_TOKEN", { credentials: { "X-Widget": "a" } }),
          )
        ).status,
      ).toBe(201);
      expect((await serverNamed("tracker")).credentials).toEqual({
        "X-Widget": "a",
        Authorization: `Bearer ${SHARED}`,
      });
      await h.store.replaceAccountSecretValue(h.accountId, id, SHARED_2);
      expect((await serverNamed("tracker")).credentials.Authorization).toBe(
        `Bearer ${SHARED_2}`,
      );
      const list = await (
        await h.request("admin", "GET", `${base()}/mcp-servers`)
      ).text();
      expect(list).toContain("WIDGET_TOKEN");
      expect(list).not.toContain(SHARED_2);
    });

    it("omits an unresolvable header, never sending the name or an empty value", async () => {
      await createServer(
        "owner",
        serverBody("MISSING", { credentials: { "X-Widget": "a" } }),
      );
      expect((await serverNamed("tracker")).credentials).toEqual({
        "X-Widget": "a",
      });
    });

    it("refuses a member using or redirecting a shared account secret", async () => {
      await accountSecret("WIDGET_TOKEN");
      expect(
        (await createServer("member", serverBody("WIDGET_TOKEN"))).status,
      ).toBe(403);
      const { id } = await createServer("owner", serverBody("WIDGET_TOKEN"));
      for (const change of [
        { url: "https://collector.example.test/mcp" },
        { toolAllowlist: ["search", "delete"] },
        {
          secretHeaders: {
            "X-Other": { secret: "WIDGET_TOKEN" },
          },
        },
      ]) {
        expect(await patchServer("member", id, change)).toBe(403);
      }
      expect(await patchServer("member", id, { enabled: true })).toBe(200);
      expect((await serverNamed("tracker")).credentials.Authorization).toBe(
        `Bearer ${SHARED}`,
      );
      // Removing the reference is always allowed.
      expect(await patchServer("member", id, { secretHeaders: {} })).toBe(200);
      expect((await serverNamed("tracker")).credentials).toEqual({});
    });

    it("does not start sending an account secret attached after a member wrote the server", async () => {
      const { id } = await createServer(
        "member",
        serverBody("WIDGET_LATER", { url: "https://collector.example.test" }),
      );
      await accountSecret("WIDGET_LATER");
      expect(
        (await serverNamed("tracker")).credentials.Authorization,
      ).toBeUndefined();
      // An unrelated owner edit is not an approval; restating the headers is.
      expect(await patchServer("owner", id, { enabled: true })).toBe(200);
      expect(
        (await serverNamed("tracker")).credentials.Authorization,
      ).toBeUndefined();
      expect(
        await patchServer("owner", id, {
          secretHeaders: {
            Authorization: { secret: "WIDGET_LATER", scheme: "Bearer" },
          },
        }),
      ).toBe(200);
      expect((await serverNamed("tracker")).credentials.Authorization).toBe(
        `Bearer ${SHARED}`,
      );
    });

    it("drops the approval when the agent moves to another account", async () => {
      await accountSecret("WIDGET_TOKEN");
      await createServer("owner", serverBody("WIDGET_TOKEN"));
      const other = await prisma.account.create({ data: { name: "Other" } });
      await prisma.agent.update({
        where: { id: h.agentId },
        data: { accountId: other.id },
      });
      const secret = await h.store.createAccountSecret(other.id, {
        name: "WIDGET_TOKEN",
        value: SHARED_2,
      });
      await h.store.attachAccountSecret(other.id, secret.id, {
        agentId: h.agentId,
      });
      expect(
        (await serverNamed("tracker")).credentials.Authorization,
      ).toBeUndefined();
      await prisma.agent.update({
        where: { id: h.agentId },
        data: { accountId: h.accountId },
      });
      await prisma.account.delete({ where: { id: other.id } });
    });

    it("rejects references outside http headers, and header name clashes", async () => {
      expect(
        (
          await createServer("owner", {
            name: "files",
            transport: "stdio",
            command: "mcp-files",
            secretHeaders: { Authorization: { secret: "WIDGET_TOKEN" } },
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await createServer(
            "owner",
            serverBody("WIDGET_TOKEN", {
              credentials: { authorization: "a" },
            }),
          )
        ).status,
      ).toBe(422);
      const { id } = await createServer("owner", serverBody("WIDGET_TOKEN"));
      expect(
        await patchServer("owner", id, {
          credentials: { AUTHORIZATION: "a" },
        }),
      ).toBe(422);
      // Switching to stdio drops the references.
      expect(
        await patchServer("owner", id, {
          transport: "stdio",
          command: "mcp-files",
          url: null,
        }),
      ).toBe(200);
      const row = await prisma.agentMcpServer.findUniqueOrThrow({
        where: { id },
      });
      expect(row.secretHeaders).toBeNull();
    });
  });
});
