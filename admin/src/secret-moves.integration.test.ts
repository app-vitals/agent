/**
 * admin/src/secret-moves.integration.test.ts
 * Moving old credential copies into secrets (secret-moves.ts and the template
 * moves), through the real APIs against a real PostgreSQL DB: real auth, real
 * caller scope, strict crypto and the real audit middleware. What the agent is
 * sent is read from the same services the runtime endpoints use. No response,
 * audit row or log line carries a value.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountService } from "./accounts.ts";
import { makeSessionCookie } from "./admin-ui.fixtures.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { SLACK_APP_ENV_NAMES } from "./agent-slack-app.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { createAgentTemplatesApp } from "./agent-templates-api.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import {
  callerScopeDepsFromServices,
  createCallerScopeResolver,
} from "./caller-scope.ts";
import { SystemClock } from "./clock.ts";
import {
  storeLiteralRoute,
  storeTemplateLiteralRoutes,
} from "./credential-routes.fixtures.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { SecretMoveService } from "./secret-moves.ts";
import { composeBundleEnv } from "./secret-references.ts";
import { SecretStoreService } from "./secret-store.ts";
import { createSecretsApp } from "./secrets-api.ts";
import { SpecialtyTypes } from "./specialty-types.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000034";
const SESSION_SECRET = "s".repeat(32);
/** Every made-up credential starts with this, so leaks are easy to spot. */
const MARK = "made-up-cred";
const VALUE = `${MARK}-one-7f3a`;
const OTHER = `${MARK}-two-91c2`;
const OWNER = "owner@doohickey.test";
const MEMBER = "member@doohickey.test";
const OTHER_OWNER = "owner@thingamajig.test";

type Caller =
  | "owner"
  | "member"
  | "otherOwner"
  | "adminKey"
  | "agentKey"
  | "toolsToken";

describeOrSkip("moving old credential copies into secrets", () => {
  let prisma: PrismaClient;
  let app: Hono;
  const crypto = makeStrictTokenCrypto(KEY);
  if (!crypto) throw new Error("test crypto");
  let store: SecretStoreService;
  let envs: AgentEnvService;
  let routes: AgentCredentialRouteService;
  let servers: AgentMcpServerService;
  let record: AgentRuntimeCredentialService;
  let templates: AgentTemplateService;
  let acct: string;
  let otherAcct: string;
  let agentA: string; // MEMBER is a member of it
  let agentB: string; // same account
  let toolsToken: string;
  let logged: string[];
  let spies: Array<{ mockRestore(): void }>;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    acct = (
      await prisma.account.create({
        data: { name: "Doohickey Co", maxAgents: 9 },
      })
    ).id;
    otherAcct = (
      await prisma.account.create({ data: { name: "Thingamajig Co" } })
    ).id;
    await prisma.accountMember.createMany({
      data: [
        { accountId: acct, email: OWNER, role: "owner" },
        { accountId: acct, email: MEMBER, role: "member" },
        { accountId: otherAcct, email: OTHER_OWNER, role: "owner" },
      ],
    });
    agentA = (
      await prisma.agent.create({ data: { accountId: acct, name: "Doo A" } })
    ).id;
    agentB = (
      await prisma.agent.create({ data: { accountId: acct, name: "Doo B" } })
    ).id;
    const member = await prisma.accountMember.findUniqueOrThrow({
      where: { email: MEMBER },
    });
    await prisma.agentMember.create({
      data: { agentId: agentA, memberId: member.id },
    });
    const tokens = new AgentTokenService(prisma);
    toolsToken = (await tokens.create(agentA, "tl", "tools")).rawToken;

    store = new SecretStoreService(prisma, crypto);
    envs = new AgentEnvService(prisma, crypto);
    record = new AgentRuntimeCredentialService(prisma, crypto);
    routes = new AgentCredentialRouteService(
      prisma,
      crypto,
      SystemClock(),
      envs,
      undefined,
      record,
      store,
    );
    servers = new AgentMcpServerService(
      prisma,
      crypto,
      SystemClock(),
      undefined,
      store,
    );
    const registry = new SpecialtyTypes({ defaultTypeName: "specialist" });
    const engine = new AgentTemplateReconcileService(prisma, crypto, registry);
    engine.setSecretStore(store);
    templates = new AgentTemplateService(prisma, crypto, registry, engine);
    templates.setSecretStore(store);

    const resolver = createCallerScopeResolver(
      callerScopeDepsFromServices({
        accountService: new AccountService(prisma),
        agentMemberService: new AgentMemberService(prisma),
      }),
    );
    const agentAccount = async (id: string) =>
      (
        await prisma.agent.findUnique({
          where: { id },
          select: { accountId: true },
        })
      )?.accountId;
    const auth = {
      sessionSecret: SESSION_SECRET,
      adminApiKeys: parseAdminApiKeys(
        `root:tok-admin:*,scoped:tok-agent:${agentA}`,
      ),
      agentTokenService: tokens,
      callerScopeResolver: resolver,
    };
    app = new Hono();
    app.use("*", auditContextMiddleware());
    app.use(
      "*",
      auditMiddleware({
        recorder: new AuditRecorder({
          prisma,
          log: (line) => logged.push(line),
          logError: (line) => logged.push(line),
        }),
        actions: AUDIT_ACTIONS,
        resolveAgentAccountId: agentAccount,
      }),
    );
    app.route(
      "/",
      createSecretsApp({
        ...auth,
        secrets: store,
        getAgentAccountId: agentAccount,
        secretMoves: new SecretMoveService({
          prisma,
          crypto,
          secrets: store,
          runtimeCredentials: record,
          routes,
        }),
      }),
    );
    app.route(
      "/",
      createAgentTemplatesApp({
        ...auth,
        templateService: templates,
        secretMoves: templates,
      }),
    );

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
    expect(logged.join("\n")).not.toContain(MARK);
    const ids = [acct, otherAcct];
    const where = {
      OR: [{ accountId: { in: ids } }, { agentId: { in: [agentA, agentB] } }],
    };
    const audit = await prisma.adminAuditEvent.findMany({ where });
    expect(JSON.stringify(audit)).not.toContain(MARK);
    await prisma.adminAuditEvent.deleteMany({ where });
    await prisma.agentTemplate.deleteMany({
      where: { accountId: { in: ids } },
    });
    await prisma.agent.deleteMany({ where: { accountId: { in: ids } } });
    await prisma.account.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  async function headers(caller: Caller): Promise<Record<string, string>> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (caller === "adminKey") h.Authorization = "Bearer tok-admin";
    else if (caller === "agentKey") h.Authorization = "Bearer tok-agent";
    else if (caller === "toolsToken") h.Authorization = `Bearer ${toolsToken}`;
    else {
      const email = {
        owner: OWNER,
        member: MEMBER,
        otherOwner: OTHER_OWNER,
      }[caller];
      h.Cookie = `admin_session=${await makeSessionCookie(
        SESSION_SECRET,
        `u-${caller}`,
        email,
        false,
      )}`;
    }
    return h;
  }

  /** Calls the API; every body is checked for credential values. */
  async function call(
    caller: Caller,
    method: string,
    path: string,
    status: number,
    body?: unknown,
    // biome-ignore lint/suspicious/noExplicitAny: test reads of response bodies
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: await headers(caller),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    expect(text).not.toContain(MARK);
    expect({ status: res.status, text }).toMatchObject({ status });
    return text ? JSON.parse(text) : null;
  }

  const move = (
    caller: Caller,
    agentId: string,
    body: Record<string, unknown>,
    status = 200,
  ) =>
    call(caller, "POST", `/agents/${agentId}/secret-moves`, status, {
      action: "move",
      ...body,
    });

  const inventory = async (agentId: string, caller: Caller = "owner") =>
    (await call(caller, "GET", `/agents/${agentId}/secret-moves`, 200))
      .items as Array<Record<string, string>>;

  const stateOf = async (agentId: string, key: string) =>
    (await inventory(agentId)).find((i) => i.key === key)?.state;

  /** The env the agent's runtime is given. */
  async function bundleEnv(agentId: string): Promise<Record<string, string>> {
    const bundle = await envs.getConfigBundle(agentId);
    return composeBundleEnv({ agentId, env: bundle?.env ?? {}, store });
  }

  const routeCredential = async (agentId: string, name: string) =>
    (await routes.listResolved(agentId)).find((r) => r.name === name)
      ?.credential.value;

  const serverHeaders = async (agentId: string, name: string) =>
    (await servers.listResolved(agentId)).find((s) => s.name === name)
      ?.credentials;

  const route = (name: string, value = VALUE) => ({
    name,
    kind: "http" as const,
    upstream: "https://api.example.com",
    credentialSource: "literal",
    credentialValue: value,
    policy: { methods: ["GET"], paths: ["/v1/**"] },
  });

  /** A stored literal route: the service refuses to create a new one. */
  const storeRoute = (
    agentId: string,
    input: Parameters<typeof storeLiteralRoute>[3],
  ) => {
    if (!crypto) throw new Error("test crypto");
    return storeLiteralRoute(prisma, crypto, agentId, input);
  };

  const server = (credentials: Record<string, string>) => ({
    name: "docs",
    transport: "http" as const,
    url: "https://mcp.example.com/mcp",
    toolAllowlist: ["search"],
    credentials,
  });

  describe("env vars", () => {
    beforeEach(async () => {
      await envs.patch(agentA, { WIDGET_TOKEN: VALUE, LOG_STYLE: "plain" });
    });

    it("lists names and states only", async () => {
      const items = await inventory(agentA, "member");
      expect(items).toContainEqual({
        kind: "env",
        key: "WIDGET_TOKEN",
        state: "to_move",
        credentialLike: true,
      } as never);
    });

    it("a member moves one to an own secret, rolls back and discards", async () => {
      const before = await bundleEnv(agentA);
      const moved = await move("member", agentA, {
        kind: "env",
        key: "WIDGET_TOKEN",
      });
      expect(moved).toMatchObject({ scope: "agent", reused: false });
      // The env copy is off, so the secret is what delivers the value.
      expect((await envs.getConfigBundle(agentA))?.env).toEqual({
        LOG_STYLE: "plain",
      });
      expect(await bundleEnv(agentA)).toEqual(before);
      expect(await stateOf(agentA, "WIDGET_TOKEN")).toBe("moved");

      await move("member", agentA, {
        action: "rollback",
        kind: "env",
        key: "WIDGET_TOKEN",
      });
      expect((await envs.getConfigBundle(agentA))?.env).toEqual(before);

      // The secret is still there and identical, so it is reused.
      const again = await move("member", agentA, {
        kind: "env",
        key: "WIDGET_TOKEN",
      });
      expect(again.reused).toBe(true);
      await move("member", agentA, {
        action: "discard",
        kind: "env",
        key: "WIDGET_TOKEN",
      });
      expect(await bundleEnv(agentA)).toEqual(before);
      expect(await stateOf(agentA, "WIDGET_TOKEN")).toBeUndefined();
      await move(
        "member",
        agentA,
        { action: "rollback", kind: "env", key: "WIDGET_TOKEN" },
        409,
      );
    });

    it("keeps the only copy when the secret is not delivered", async () => {
      await move("owner", agentA, { kind: "env", key: "WIDGET_TOKEN" });
      await store.deleteAgentSecret(agentA, "WIDGET_TOKEN");
      await move(
        "owner",
        agentA,
        { action: "discard", kind: "env", key: "WIDGET_TOKEN" },
        409,
      );
    });

    it("an agent with every variable moved keeps its tools", async () => {
      await envs.deleteKey(agentA, "LOG_STYLE");
      await prisma.agentTool.create({
        data: { agentId: agentA, pattern: "Read" },
      });
      await move("owner", agentA, { kind: "env", key: "WIDGET_TOKEN" });
      expect((await envs.getConfigBundle(agentA))?.allowedTools).toEqual([
        "Read",
      ]);
    });

    it("refuses tokens, other accounts and members of other agents", async () => {
      await envs.patch(agentB, { WIDGET_TOKEN: VALUE });
      const body = { kind: "env", key: "WIDGET_TOKEN" };
      await move("toolsToken", agentA, body, 403);
      await move("otherOwner", agentA, body, 403);
      await move("member", agentB, body, 403);
      await move("member", agentA, { ...body, scope: "account" }, 403);
      expect(await stateOf(agentA, "WIDGET_TOKEN")).toBe("to_move");
    });

    it("refuses an API key scoped to the agent, which may read", async () => {
      // Route policy admits this key: only the handler's own check refuses it.
      const items = await inventory(agentA, "agentKey");
      expect(items.map((i) => i.key)).toContain("WIDGET_TOKEN");
      await move("agentKey", agentA, { kind: "env", key: "WIDGET_TOKEN" }, 403);
      expect(await stateOf(agentA, "WIDGET_TOKEN")).toBe("to_move");
      expect(await store.listAgentSecrets(agentA)).toEqual([]);
    });

    it("merges identical values into one account secret, never different ones", async () => {
      await envs.patch(agentB, { WIDGET_TOKEN: VALUE });
      const body = { kind: "env", key: "WIDGET_TOKEN", scope: "account" };
      expect((await move("owner", agentA, body)).reused).toBe(false);
      expect((await move("adminKey", agentB, body)).reused).toBe(true);
      expect(await store.listAccountSecrets(acct)).toHaveLength(1);
      expect((await bundleEnv(agentB)).WIDGET_TOKEN).toBe(VALUE);

      const third = (
        await prisma.agent.create({ data: { accountId: acct, name: "Doo C" } })
      ).id;
      await envs.patch(third, { WIDGET_TOKEN: OTHER });
      await move("owner", third, body, 409);
      await move("owner", third, { kind: "env", key: "WIDGET_TOKEN" });
      expect((await bundleEnv(third)).WIDGET_TOKEN).toBe(OTHER);
    });

    describe("a shared secret with a different value reaches the agent", () => {
      const body = { kind: "env", key: "WIDGET_TOKEN" };
      const own = { ...body, scope: "agent" };

      beforeEach(async () => {
        const shared = await store.createAccountSecret(acct, {
          name: "WIDGET_TOKEN",
          value: OTHER,
        });
        await store.attachAccountSecret(acct, shared.id, { agentId: agentA });
      });

      const nothingMoved = async () => {
        expect(await store.listAgentSecrets(agentA)).toEqual([]);
        expect(await stateOf(agentA, "WIDGET_TOKEN")).toBe("to_move");
      };

      it("an owner overrides it by asking for the agent's own", async () => {
        await move("owner", agentA, body, 409);
        await move("owner", agentA, { ...body, scope: "account" }, 409);
        await move("member", agentA, own, 409);
        await nothingMoved();

        expect(await move("owner", agentA, own)).toMatchObject({
          scope: "agent",
          reused: false,
        });
        expect((await bundleEnv(agentA)).WIDGET_TOKEN).toBe(VALUE);
        // The shared secret keeps its value for everyone else.
        expect(
          await store.matchAccountSecret(acct, "WIDGET_TOKEN", OTHER),
        ).toMatchObject({ same: true });
      });

      it("not while a route uses the shared one", async () => {
        await routes.create(
          agentA,
          {
            name: "widgets",
            kind: "http",
            upstream: "https://api.example.com",
            credentialSource: "secret:WIDGET_TOKEN",
            policy: { methods: ["GET"], paths: ["/v1/**"] },
          },
          { mayUseAccountSecrets: true },
        );
        await move("owner", agentA, own, 409);
        await nothingMoved();
        expect(await routeCredential(agentA, "widgets")).toBe(OTHER);
      });

      it("not while an MCP server uses the shared one", async () => {
        await servers.create(
          agentA,
          {
            name: "docs",
            transport: "http",
            url: "https://mcp.example.com/mcp",
            secretHeaders: { "X-Shared": { secret: "WIDGET_TOKEN" } },
          },
          null,
          { mayUseAccountSecrets: true },
        );
        await move("owner", agentA, own, 409);
        await nothingMoved();
        expect(await serverHeaders(agentA, "docs")).toEqual({
          "X-Shared": OTHER,
        });
      });

      it("not while the model sign-in uses the shared one", async () => {
        await prisma.agent.update({
          where: { id: agentA },
          data: { modelSignInSecret: "WIDGET_TOKEN" },
        });
        await move("owner", agentA, own, 409);
        await nothingMoved();
      });
    });

    it("exposes an identical brokered secret it moves onto", async () => {
      const body = { kind: "env", key: "WIDGET_TOKEN" };
      await store.setAgentSecret(agentA, "WIDGET_TOKEN", {
        value: VALUE,
        delivery: "broker",
      });
      expect(await move("owner", agentA, body)).toMatchObject({
        scope: "agent",
        reused: true,
      });
      expect((await bundleEnv(agentA)).WIDGET_TOKEN).toBe(VALUE);

      await envs.patch(agentB, { WIDGET_TOKEN: VALUE });
      const shared = await store.createAccountSecret(acct, {
        name: "WIDGET_TOKEN",
        value: VALUE,
      });
      await store.attachAccountSecret(acct, shared.id, {
        agentId: agentB,
        delivery: "broker",
      });
      expect(await move("owner", agentB, body)).toMatchObject({
        scope: "account",
        reused: true,
      });
      expect((await bundleEnv(agentB)).WIDGET_TOKEN).toBe(VALUE);
    });

    it("never compares a member's value with a shared secret", async () => {
      const shared = await store.createAccountSecret(acct, {
        name: "WIDGET_TOKEN",
        value: VALUE,
      });
      await store.attachAccountSecret(acct, shared.id, { agentId: agentA });
      const same = await move(
        "member",
        agentA,
        { kind: "env", key: "WIDGET_TOKEN" },
        409,
      );
      await envs.patch(agentA, { WIDGET_TOKEN: OTHER });
      const differs = await move(
        "member",
        agentA,
        { kind: "env", key: "WIDGET_TOKEN" },
        409,
      );
      expect(differs).toEqual(same);
    });

    it("leaves platform names as variables", async () => {
      await envs.patch(agentA, {
        SHIPWRIGHT_TASK_STORE_TOKEN: VALUE,
        lower_token: VALUE,
      });
      for (const key of ["SHIPWRIGHT_TASK_STORE_TOKEN", "lower_token"]) {
        expect(await stateOf(agentA, key)).toBe("stays");
        await move("owner", agentA, { kind: "env", key }, 422);
      }
    });

    it("neither lists nor moves old Slack app rows", async () => {
      // Seeded directly: AgentEnvService no longer writes these names.
      await prisma.agentEnv.createMany({
        data: SLACK_APP_ENV_NAMES.map((key) => ({
          agentId: agentA,
          key,
          value: crypto.encrypt(VALUE),
          secret: true,
        })),
      });
      const keys = (await inventory(agentA)).map((i) => i.key);
      expect(keys).toContain("WIDGET_TOKEN");
      for (const key of SLACK_APP_ENV_NAMES) {
        expect(keys).not.toContain(key);
        await move("owner", agentA, { kind: "env", key }, 422);
      }
      expect(await store.listAgentSecrets(agentA)).toEqual([]);
    });

    it("removes a duplicate of a record entry without touching the record", async () => {
      await envs.patch(agentA, { SLACK_BOT_TOKEN: VALUE });
      await record.set(agentA, { SLACK_BOT_TOKEN: OTHER });
      expect(
        (await inventory(agentA)).filter((i) => i.key === "SLACK_BOT_TOKEN"),
      ).toMatchObject([
        { kind: "env", state: "env_copy" },
        { kind: "runtimeCredential", state: "stays" },
      ]);
      await move("member", agentA, {
        action: "discard",
        kind: "env",
        key: "SLACK_BOT_TOKEN",
      });
      expect(await record.resolve(agentA)).toEqual({ SLACK_BOT_TOKEN: OTHER });
      expect((await envs.getConfigBundle(agentA))?.env).not.toHaveProperty(
        "SLACK_BOT_TOKEN",
      );
    });

    it("moves an env-only record name into the record", async () => {
      await envs.patch(agentA, { GROQ_API_KEY: VALUE });
      await move("member", agentA, { kind: "env", key: "GROQ_API_KEY" });
      expect(await record.resolve(agentA)).toEqual({ GROQ_API_KEY: VALUE });
      expect((await envs.getConfigBundle(agentA))?.env).not.toHaveProperty(
        "GROQ_API_KEY",
      );
    });

    it("never overwrites a record entry with the env copy", async () => {
      await envs.patch(agentA, { GROQ_API_KEY: VALUE });
      await record.set(agentA, { GROQ_API_KEY: OTHER });
      await move("owner", agentA, { kind: "env", key: "GROQ_API_KEY" }, 409);
      expect(await record.resolve(agentA)).toEqual({ GROQ_API_KEY: OTHER });
    });

    it("never discards the only copy of a record name", async () => {
      await envs.patch(agentA, { GROQ_API_KEY: VALUE });
      await move(
        "owner",
        agentA,
        { action: "discard", kind: "env", key: "GROQ_API_KEY" },
        409,
      );
      expect((await envs.getConfigBundle(agentA))?.env.GROQ_API_KEY).toBe(
        VALUE,
      );
    });

    it("keeps the GitHub PAT env copy an agent still needs", async () => {
      // No brokered gh or git route (the test has no platform routes for gh
      // without repos), and self-hosted: the runtime may read the env.
      await prisma.agent.update({
        where: { id: agentA },
        data: { selfHosted: true },
      });
      await envs.patch(agentA, { GH_TOKEN: VALUE });
      await record.set(agentA, { GH_TOKEN: VALUE });
      await move(
        "owner",
        agentA,
        { action: "discard", kind: "env", key: "GH_TOKEN" },
        409,
      );
    });

    it("moves a GitHub PAT into the record and keeps the env copy still needed", async () => {
      await prisma.agent.update({
        where: { id: agentA },
        data: { selfHosted: true },
      });
      await envs.patch(agentA, { GH_TOKEN: VALUE });
      await move("owner", agentA, { kind: "env", key: "GH_TOKEN" });
      expect(await record.resolve(agentA)).toEqual({ GH_TOKEN: VALUE });
      expect((await envs.getConfigBundle(agentA))?.env.GH_TOKEN).toBe(VALUE);
      expect(await stateOf(agentA, "GH_TOKEN")).toBe("stays");
    });
  });

  describe("upgrade from old route rows", () => {
    it("keeps serving a stored literal and reports it and a retired agent-env route", async () => {
      await storeRoute(agentA, route("widgets"));
      await prisma.agentCredentialRoute.create({
        data: {
          agentId: agentA,
          name: "legacy",
          kind: "http",
          upstream: "https://api.example.com",
          sourceKind: "agent-env",
          sourceRef: "WIDGET_TOKEN",
          policy: { methods: ["GET"], paths: ["/v1/**"] },
          updatedAt: new Date(),
        },
      });

      expect(await routeCredential(agentA, "widgets")).toBe(VALUE);
      expect(await routeCredential(agentA, "legacy")).toBeNull();
      expect(await stateOf(agentA, "widgets")).toBe("to_move");
      const legacy = (await inventory(agentA)).find((i) => i.key === "legacy");
      expect(legacy?.state).toBe("stays");
      expect(legacy?.reason).toContain("secret:WIDGET_TOKEN");
      expect(JSON.stringify(await inventory(agentA))).not.toContain(VALUE);
    });
  });

  describe("credential route literals", () => {
    let routeId: string;

    beforeEach(async () => {
      routeId = (await storeRoute(agentA, route("widgets"))).id;
    });

    const widgets = { kind: "route", key: "widgets" };
    const moveIt = (extra: Record<string, unknown> = {}) =>
      move("owner", agentA, {
        ...widgets,
        secretName: "WIDGET_TOKEN",
        ...extra,
      });

    it("only an admin or the owner moves one", async () => {
      await move(
        "member",
        agentA,
        { ...widgets, secretName: "WIDGET_TOKEN" },
        403,
      );
    });

    it("serves the secret, keeps the literal, and rolls back", async () => {
      await moveIt();
      expect(await routeCredential(agentA, "widgets")).toBe(VALUE);
      // The secret is what is served: a new value shows at once.
      await store.setAgentSecret(agentA, "WIDGET_TOKEN", { value: OTHER });
      expect(await routeCredential(agentA, "widgets")).toBe(OTHER);
      // Without the secret the literal does not stand in.
      await store.deleteAgentSecret(agentA, "WIDGET_TOKEN");
      expect(await routeCredential(agentA, "widgets")).toBeNull();
      await move("owner", agentA, { ...widgets, action: "discard" }, 409);
      await move("owner", agentA, { ...widgets, action: "rollback" });
      expect(await routeCredential(agentA, "widgets")).toBe(VALUE);
    });

    it("keeps the literal through an unrelated edit, not a redirect", async () => {
      await moveIt();
      await routes.update(agentA, routeId, { enabled: false });
      await routes.update(agentA, routeId, { enabled: true });
      expect(await stateOf(agentA, "widgets")).toBe("moved");
      await routes.update(agentA, routeId, {
        upstream: "https://other.example.com",
      });
      await move("owner", agentA, { ...widgets, action: "rollback" }, 409);
    });

    it("discards the literal", async () => {
      await moveIt();
      await move("owner", agentA, { ...widgets, action: "discard" });
      expect(await routeCredential(agentA, "widgets")).toBe(VALUE);
      await move("owner", agentA, { ...widgets, action: "rollback" }, 409);
      const row = await prisma.agentCredentialRoute.findUniqueOrThrow({
        where: { id: routeId },
      });
      expect(row.literalEncrypted).toBeNull();
    });

    it("merges two agents' routes into one approved account secret", async () => {
      await storeRoute(agentB, route("widgets"));
      expect((await moveIt({ scope: "account" })).reused).toBe(false);
      const second = await move("owner", agentB, {
        ...widgets,
        secretName: "WIDGET_TOKEN",
        scope: "account",
      });
      expect(second.reused).toBe(true);
      expect(await routeCredential(agentA, "widgets")).toBe(VALUE);
      expect(await routeCredential(agentB, "widgets")).toBe(VALUE);
    });

    it("moves an npm route to a shared secret and discards the literal", async () => {
      // An npm approval covers the scopes, unlike the other kinds'.
      const { id } = await storeRoute(agentA, {
        ...route("packages"),
        kind: "npm",
        upstream: "https://registry.example.com",
        policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
        scopes: ["@example-scope"],
      });
      const packages = { kind: "route", key: "packages" };
      await move("owner", agentA, {
        ...packages,
        secretName: "NPM_TOKEN",
        scope: "account",
      });
      expect(await routeCredential(agentA, "packages")).toBe(VALUE);
      await move("owner", agentA, { ...packages, action: "discard" });
      expect(await routeCredential(agentA, "packages")).toBe(VALUE);
      const row = await prisma.agentCredentialRoute.findUniqueOrThrow({
        where: { id },
      });
      expect(row.literalEncrypted).toBeNull();
    });

    it("keeps the literal when the shared secret's approval lapsed", async () => {
      await moveIt({ scope: "account" });
      await prisma.agentCredentialRoute.update({
        where: { id: routeId },
        data: { policy: { methods: ["GET"], paths: ["/v2/**"] } },
      });
      expect(await routeCredential(agentA, "widgets")).toBeNull();
      await move("owner", agentA, { ...widgets, action: "discard" }, 409);
      const row = await prisma.agentCredentialRoute.findUniqueOrThrow({
        where: { id: routeId },
      });
      expect(row.literalEncrypted).not.toBeNull();
    });

    it("creates nothing when a different value holds the name", async () => {
      await store.setAgentSecret(agentA, "WIDGET_TOKEN", { value: OTHER });
      await move(
        "owner",
        agentA,
        { ...widgets, secretName: "WIDGET_TOKEN" },
        409,
      );
      expect(await stateOf(agentA, "widgets")).toBe("to_move");
    });
  });

  describe("MCP server headers", () => {
    let serverId: string;
    const credentials = {
      Authorization: `Bearer ${VALUE}`,
      "X-Extra": OTHER,
    };

    beforeEach(async () => {
      serverId = (await servers.create(agentA, server(credentials))).id;
    });

    const header = { kind: "mcpHeader", key: "docs", header: "Authorization" };
    const moveIt = () =>
      move("owner", agentA, {
        ...header,
        secretName: "DOCS_TOKEN",
        scheme: "Bearer",
      });

    it("sends the secret instead of the stored header, then discards it", async () => {
      await move(
        "member",
        agentA,
        { ...header, secretName: "DOCS_TOKEN" },
        403,
      );
      await moveIt();
      expect(await serverHeaders(agentA, "docs")).toEqual(credentials);
      // An edit that keeps the reference is not refused.
      await servers.update(agentA, serverId, { enabled: true });

      await store.deleteAgentSecret(agentA, "DOCS_TOKEN");
      expect(await serverHeaders(agentA, "docs")).toEqual({
        "X-Extra": OTHER,
      });
      await move("owner", agentA, { ...header, action: "discard" }, 409);
      await move("owner", agentA, { ...header, action: "rollback" });
      expect(await serverHeaders(agentA, "docs")).toEqual(credentials);

      await moveIt();
      await move("owner", agentA, { ...header, action: "discard" });
      expect(await serverHeaders(agentA, "docs")).toEqual(credentials);
      const row = await prisma.agentMcpServer.findUniqueOrThrow({
        where: { id: serverId },
      });
      expect(row.credentialKeys).toEqual(["X-Extra"]);
    });

    it("refuses a scheme the header does not start with", async () => {
      await move(
        "owner",
        agentA,
        { ...header, secretName: "DOCS_TOKEN", scheme: "Token" },
        422,
      );
    });

    it("refuses what the server could not be read back with", async () => {
      const refuse = async (
        stored: Record<string, string>,
        body: Record<string, unknown>,
      ) => {
        await servers.update(agentA, serverId, { credentials: stored });
        await move(
          "owner",
          agentA,
          { ...header, secretName: "DOCS_TOKEN", ...body },
          422,
        );
        expect(await store.listAgentSecrets(agentA)).toEqual([]);
        expect(await serverHeaders(agentA, "docs")).toEqual(stored);
      };
      await refuse({ Authorization: `a+b ${VALUE}` }, { scheme: "a+b" });
      await refuse({ "Bad Name": VALUE }, { header: "Bad Name" });
      // 20 approved references already, the most a server takes.
      await servers.update(
        agentA,
        serverId,
        {
          secretHeaders: Object.fromEntries(
            Array.from({ length: 20 }, (_, i) => [
              `X-Ref-${i}`,
              { secret: `REF_${i}` },
            ]),
          ),
        },
        null,
        { mayUseAccountSecrets: true },
      );
      await refuse({ Authorization: VALUE }, {});
    });

    it("never approves another header's shared secret by moving one", async () => {
      // Referenced before the account secret reached the agent: unapproved.
      await servers.create(agentB, {
        ...server({ Authorization: VALUE }),
        secretHeaders: { "X-Shared": { secret: "SHARED_TOKEN" } },
      });
      const shared = await store.createAccountSecret(acct, {
        name: "SHARED_TOKEN",
        value: OTHER,
      });
      await store.attachAccountSecret(acct, shared.id, { agentId: agentB });
      await move("owner", agentB, { ...header, secretName: "DOCS_TOKEN" }, 409);
      expect(await store.listAgentSecrets(agentB)).toEqual([]);
      expect(await serverHeaders(agentB, "docs")).toEqual({
        Authorization: VALUE,
      });
    });

    describe("a member's reference to a name an account secret also has", () => {
      const secretHeaders = { "X-Shared": { secret: "SHARED_TOKEN" } };
      let refId: string;

      beforeEach(async () => {
        refId = (
          await servers.create(agentB, {
            ...server({ Authorization: VALUE }),
            secretHeaders,
          })
        ).id;
      });

      const attachShared = async () => {
        const shared = await store.createAccountSecret(acct, {
          name: "SHARED_TOKEN",
          value: OTHER,
        });
        await store.attachAccountSecret(acct, shared.id, { agentId: agentB });
      };
      const moveB = (status = 200) =>
        move("owner", agentB, { ...header, secretName: "DOCS_TOKEN" }, status);

      it("is not approved by a move before the secret is attached", async () => {
        expect((await moveB(409)).error).toContain("SHARED_TOKEN");
        expect(await store.listAgentSecrets(agentB)).toEqual([]);
        await attachShared();
        expect(await serverHeaders(agentB, "docs")).toEqual({
          Authorization: VALUE,
        });
      });

      it("is not approved by a move while an own secret shadows it", async () => {
        await store.setAgentSecret(agentB, "SHARED_TOKEN", {
          value: `${MARK}-own`,
        });
        await attachShared();
        await moveB(409);
        await store.deleteAgentSecret(agentB, "SHARED_TOKEN");
        expect(await serverHeaders(agentB, "docs")).toEqual({
          Authorization: VALUE,
        });
      });

      it("moves once an owner approved it", async () => {
        await attachShared();
        await servers.update(agentB, refId, { secretHeaders }, null, {
          mayUseAccountSecrets: true,
        });
        await moveB();
        expect(await serverHeaders(agentB, "docs")).toEqual({
          Authorization: VALUE,
          "X-Shared": OTHER,
        });
      });

      it("stays unapproved when a moved header is rolled back", async () => {
        await attachShared();
        await servers.update(agentB, refId, { secretHeaders }, null, {
          mayUseAccountSecrets: true,
        });
        await moveB();
        // The approval lapses with the destination it was given for.
        await prisma.agentMcpServer.update({
          where: { id: refId },
          data: { url: "https://other.example.com/mcp" },
        });
        await move("owner", agentB, { ...header, action: "rollback" });
        expect(await serverHeaders(agentB, "docs")).toEqual({
          Authorization: VALUE,
        });
      });
    });

    it("rolls one header back and keeps sending the other's secret", async () => {
      const extra = { ...header, header: "X-Extra" };
      // Shared, so it is sent only while the approval still matches.
      await move("owner", agentA, {
        ...extra,
        secretName: "EXTRA_TOKEN",
        scope: "account",
      });
      await moveIt();
      await move("owner", agentA, { ...extra, action: "discard" });
      await move("owner", agentA, { ...header, action: "rollback" });
      expect(await serverHeaders(agentA, "docs")).toEqual(credentials);
      expect(
        (await inventory(agentA)).filter((i) => i.kind === "mcpHeader"),
      ).toMatchObject([{ header: "Authorization", state: "to_move" }]);
    });

    it("keeps the stored header when the shared secret's approval lapsed", async () => {
      await move("owner", agentA, {
        ...header,
        secretName: "DOCS_TOKEN",
        scheme: "Bearer",
        scope: "account",
      });
      await prisma.agentMcpServer.update({
        where: { id: serverId },
        data: { toolAllowlist: ["search", "delete"] },
      });
      expect(await serverHeaders(agentA, "docs")).toEqual({
        "X-Extra": OTHER,
      });
      await move("owner", agentA, { ...header, action: "discard" }, 409);
      const row = await prisma.agentMcpServer.findUniqueOrThrow({
        where: { id: serverId },
      });
      expect(row.credentialKeys).toContain("Authorization");
    });
  });

  describe("template items", () => {
    let templateId: string;
    let detached: string;

    beforeEach(async () => {
      detached = (
        await prisma.agent.create({
          data: { accountId: acct, name: "Doo D", templateDetached: true },
        })
      ).id;
      const items: Parameters<typeof templates.replace>[2] = [
        {
          kind: "credentialRoute",
          key: "widgets",
          payload: {
            kind: "http",
            upstream: "https://api.example.com",
            policy: { methods: ["GET"], paths: ["/v1/**"] },
            credentialValue: VALUE,
          },
        },
        {
          kind: "mcpServer",
          key: "docs",
          payload: {
            transport: "http",
            url: "https://mcp.example.com/mcp",
            credentials: { Authorization: `Bearer ${OTHER}` },
          },
        },
        {
          kind: "env",
          key: "GADGET_TOKEN",
          payload: { value: VALUE, secret: true },
        },
      ];
      // The route literal is stored already: a save refuses only a new one.
      if (!crypto) throw new Error("test crypto");
      await storeTemplateLiteralRoutes(
        prisma,
        crypto,
        { accountId: acct, specialty: "specialist" },
        items,
      );
      const { template } = await templates.replace(
        { kind: "account", accountId: acct },
        { specialty: "specialist" },
        items,
      );
      templateId = template.id;
    });

    const moveItem = (
      body: Record<string, unknown>,
      status = 200,
      caller: Caller = "owner",
    ) =>
      call(
        caller,
        "POST",
        `/templates/${templateId}/secret-moves`,
        status,
        body,
      );

    it("lists names only, for the owner", async () => {
      const path = `/templates/${templateId}/secret-moves`;
      const { items } = await call("owner", "GET", path, 200);
      expect(items.map((i: { state: string }) => i.state)).toEqual([
        "to_move",
        "to_move",
        "to_move",
      ]);
      await call("member", "GET", path, 403);
      await call("otherOwner", "GET", path, 404);
    });

    it("moves every item and following agents keep what they get", async () => {
      const before = {
        route: await routeCredential(agentA, "widgets"),
        headers: await serverHeaders(agentA, "docs"),
        env: (await bundleEnv(agentA)).GADGET_TOKEN,
      };
      expect(before.route).toBe(VALUE);
      await moveItem(
        {
          kind: "credentialRoute",
          key: "widgets",
          secretName: "WIDGET_TOKEN",
        },
        403,
        "member",
      );
      await moveItem({
        kind: "credentialRoute",
        key: "widgets",
        secretName: "WIDGET_TOKEN",
      });
      await moveItem({
        kind: "mcpServer",
        key: "docs",
        header: "Authorization",
        secretName: "DOCS_TOKEN",
        scheme: "Bearer",
      });
      await moveItem({ kind: "env", key: "GADGET_TOKEN" });

      expect({
        route: await routeCredential(agentA, "widgets"),
        headers: await serverHeaders(agentA, "docs"),
        env: (await bundleEnv(agentA)).GADGET_TOKEN,
      }).toEqual(before);
      expect(
        (await envs.getConfigBundle(agentA))?.env ?? {},
      ).not.toHaveProperty("GADGET_TOKEN");
      expect(await routeCredential(detached, "widgets")).toBeUndefined();
      const { items } = await call(
        "owner",
        "GET",
        `/templates/${templateId}/secret-moves`,
        200,
      );
      expect(items).toEqual([]);
      const stored = await prisma.agentTemplateItem.findMany({
        where: { templateId },
      });
      expect(JSON.stringify(stored)).not.toContain("credentialValue");
    });

    it("moves a CODEX_API_KEY item stored before templates refused it", async () => {
      const item = await prisma.agentTemplateItem.findFirstOrThrow({
        where: { templateId, key: "GADGET_TOKEN" },
      });
      await prisma.agentTemplateItem.update({
        where: { id: item.id },
        data: { key: "CODEX_API_KEY" },
      });
      // The copy an older release applied.
      await prisma.agentEnv.create({
        data: {
          agentId: agentA,
          key: "CODEX_API_KEY",
          value: crypto.encrypt(VALUE),
          secret: true,
          source: "template",
        },
      });
      expect(await bundleEnv(agentB)).not.toHaveProperty("CODEX_API_KEY");

      await moveItem({ kind: "env", key: "CODEX_API_KEY" });

      const fresh = (
        await prisma.agent.create({
          data: { accountId: acct, name: "Doo E", specialty: "specialist" },
        })
      ).id;
      for (const id of [agentA, agentB, fresh]) {
        expect((await bundleEnv(id)).CODEX_API_KEY).toBe(VALUE);
      }
    });

    it("moves one header of an MCP item and keeps the others", async () => {
      const credentials = {
        Authorization: `Bearer ${VALUE}`,
        "X-Extra": OTHER,
      };
      await templates.putItem(
        { kind: "account", accountId: acct },
        templateId,
        {
          kind: "mcpServer",
          key: "docs",
          payload: {
            transport: "http",
            url: "https://mcp.example.com/mcp",
            credentials,
          },
        },
      );
      expect(await serverHeaders(agentA, "docs")).toEqual(credentials);
      const docsHeaders = async () =>
        (
          await call(
            "owner",
            "GET",
            `/templates/${templateId}/secret-moves`,
            200,
          )
        ).items
          .filter((i: { key: string }) => i.key === "docs")
          .map((i: { header: string; state: string }) => [i.header, i.state]);

      await moveItem({
        kind: "mcpServer",
        key: "docs",
        header: "Authorization",
        secretName: "DOCS_TOKEN",
        scheme: "Bearer",
      });
      expect(await serverHeaders(agentA, "docs")).toEqual(credentials);
      expect(await docsHeaders()).toEqual([["X-Extra", "to_move"]]);

      // The second move keeps the first one's reference.
      await moveItem({
        kind: "mcpServer",
        key: "docs",
        header: "X-Extra",
        secretName: "DOCS_EXTRA",
      });
      expect(await serverHeaders(agentA, "docs")).toEqual(credentials);
      expect(await docsHeaders()).toEqual([]);
    });

    it("leaves an agent's parked copy and reuses its account secret", async () => {
      await move("owner", agentA, {
        kind: "route",
        key: "widgets",
        secretName: "WIDGET_TOKEN",
        scope: "account",
      });
      const result = await moveItem({
        kind: "credentialRoute",
        key: "widgets",
        secretName: "WIDGET_TOKEN",
      });
      expect(result.reused).toBe(true);
      expect(await stateOf(agentA, "widgets")).toBe("moved");
    });

    it("leaves seed-managed items for the seed to own", async () => {
      await prisma.agentTemplateItem.updateMany({
        where: { templateId },
        data: { managedBy: "seed" },
      });
      const { items } = await call(
        "owner",
        "GET",
        `/templates/${templateId}/secret-moves`,
        200,
      );
      expect(items.map((i: { state: string }) => i.state)).toEqual([
        "stays",
        "stays",
        "stays",
      ]);
      await moveItem(
        {
          kind: "credentialRoute",
          key: "widgets",
          secretName: "WIDGET_TOKEN",
        },
        422,
      );
    });

    it("refuses a scheme that is not a single auth word", async () => {
      await templates.putItem(
        { kind: "account", accountId: acct },
        templateId,
        {
          kind: "mcpServer",
          key: "docs",
          payload: {
            transport: "http",
            url: "https://mcp.example.com/mcp",
            // The scheme below is a real prefix, so only its shape refuses it.
            credentials: { Authorization: `Token ${MARK} ${OTHER}` },
          },
        },
      );
      await moveItem(
        {
          kind: "mcpServer",
          key: "docs",
          header: "Authorization",
          secretName: "DOCS_TOKEN",
          scheme: `Token ${MARK}`,
        },
        422,
      );
      expect(await store.listAccountSecrets(acct)).toEqual([]);
    });

    it("refuses when a following agent's own secret differs", async () => {
      await store.setAgentSecret(agentB, "WIDGET_TOKEN", { value: OTHER });
      const body = await moveItem(
        {
          kind: "credentialRoute",
          key: "widgets",
          secretName: "WIDGET_TOKEN",
        },
        409,
      );
      expect(body.error).toContain("Doo B");
      expect(await store.listAccountSecrets(acct)).toEqual([]);
    });

    const itemState = async (key: string) =>
      (
        await call("owner", "GET", `/templates/${templateId}/secret-moves`, 200)
      ).items.find((i: { key: string }) => i.key === key)?.state;

    it("refuses when the account secret holds a different value", async () => {
      await store.createAccountSecret(acct, {
        name: "WIDGET_TOKEN",
        value: OTHER,
      });
      await moveItem(
        {
          kind: "credentialRoute",
          key: "widgets",
          secretName: "WIDGET_TOKEN",
        },
        409,
      );
      expect(await itemState("widgets")).toBe("to_move");
      expect(await routeCredential(agentA, "widgets")).toBe(VALUE);
      expect(await routeCredential(agentB, "widgets")).toBe(VALUE);
    });

    it("refuses an env move a follower's brokered attachment would hide", async () => {
      const shared = await store.createAccountSecret(acct, {
        name: "GADGET_TOKEN",
        value: VALUE,
      });
      await store.attachAccountSecret(acct, shared.id, {
        agentId: agentB,
        delivery: "broker",
      });
      const body = await moveItem({ kind: "env", key: "GADGET_TOKEN" }, 409);
      expect(body.error).toContain("Doo B");
      expect(await itemState("GADGET_TOKEN")).toBe("to_move");
      expect((await bundleEnv(agentB)).GADGET_TOKEN).toBe(VALUE);
    });

    it("refuses an env move that gives back a variable an agent removed", async () => {
      await envs.deleteKey(agentB, "GADGET_TOKEN");
      const body = await moveItem({ kind: "env", key: "GADGET_TOKEN" }, 409);
      expect(body.error).toContain("Doo B");
      expect(body.error).not.toContain("Doo A");
      expect(await bundleEnv(agentB)).not.toHaveProperty("GADGET_TOKEN");
      expect(await store.listAccountSecrets(acct)).toEqual([]);
    });

    it("moves an env item over an agent's own moved copy", async () => {
      await move("owner", agentA, {
        kind: "env",
        key: "GADGET_TOKEN",
        scope: "account",
      });
      const result = await moveItem({ kind: "env", key: "GADGET_TOKEN" });
      expect(result.reused).toBe(true);
      expect((await bundleEnv(agentA)).GADGET_TOKEN).toBe(VALUE);
      expect((await bundleEnv(agentB)).GADGET_TOKEN).toBe(VALUE);
    });
  });
});
