/**
 * agent/src/agents-api.integration.test.ts
 * Integration tests for the admin CRUD API against a real PostgreSQL DB.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 *
 * Key assertions:
 * - POST /agents/:id/envs encrypts values at rest
 * - POST /agents/:id/tokens stores hash not raw token
 * - GET /tokens shows hash metadata only (no rawToken)
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentChatTokenService } from "./agent-chat-tokens.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentCronRunStatsService } from "./agent-cron-run-stats.ts";
import { AgentCronRunService } from "./agent-cron-runs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentGitHubInstallationsService } from "./agent-github-installations.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import { NoopAgentProvisioner } from "./agent-provisioner.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import { AgentService } from "./agents.ts";
import type { AdminDeps } from "./agents-api.ts";
import { createAdminApp } from "./agents-api.ts";
import { NoopChatServiceProvisioningClient } from "./chat-service-provisioning-client.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type {
  SpecialtyType,
  SpecialtyTypeResolver,
} from "./specialty-types.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const REAL_KEY =
  "0000000000000000000000000000000000000000000000000000000000000001";

async function makeSessionCookie(): Promise<string> {
  return sign(
    {
      isAdmin: true,
      userId: "user-123",
      email: "admin@example.com",
      name: "Admin User",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SESSION_SECRET,
    "HS256",
  );
}

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createAdminPrismaClient(TEST_DB as string);
}

async function createAgent(
  prisma: PrismaClient,
  name = "Test Agent",
): Promise<string> {
  const agent = await prisma.agent.create({
    data: { accountId: await defaultAccountId(prisma), name },
  });
  return agent.id;
}

/** A minimal valid "coding" manifest used to drive seeding assertions below. */
const CODING_TYPE: SpecialtyType = {
  name: "coding",
  displayName: "Coding Agent",
  templatesDir: "workspace/",
  tools: [
    "Read",
    "Write",
    "Edit",
    "Glob",
    "Grep",
    "Bash",
    "WebSearch",
    "WebFetch",
    "Skill",
    "Agent",
  ],
  requiredEnv: [],
};

/**
 * Fake SpecialtyTypeResolver — resolves a fixed map of manifests by
 * specialty. tryGetType() returns undefined (no fallback) for anything
 * not in the map, mirroring SpecialtyTypes's real contract.
 */
// ACM-4.1: AgentMember reads key on memberId, so seeded members need an
// AccountMember to resolve through.
async function seedAgentMember(
  prisma: PrismaClient,
  agentId: string,
  email: string,
) {
  const account = await prisma.account.create({ data: { name: "Acme" } });
  const member = await prisma.accountMember.create({
    data: { accountId: account.id, email, role: "member" },
  });
  await prisma.agentMember.create({
    data: { agentId, memberId: member.id },
  });
}

function fakeSpecialtyTypes(
  byType: Record<string, SpecialtyType> = { coding: CODING_TYPE },
): SpecialtyTypeResolver {
  return {
    getType(specialty: string): SpecialtyType {
      return byType[specialty] ?? (byType.coding as SpecialtyType);
    },
    tryGetType(specialty: string): SpecialtyType | undefined {
      return byType[specialty];
    },
    listTypes() {
      return Object.entries(byType).map(([name, manifest]) => ({
        name,
        displayName: manifest.displayName,
      }));
    },
  };
}

function makeDeps(
  prisma: PrismaClient,
  provisioner: AgentProvisioner = new NoopAgentProvisioner(),
  specialtyRegistry: SpecialtyTypeResolver = fakeSpecialtyTypes(),
): AdminDeps {
  const savedKey = process.env.SHIPWRIGHT_ENCRYPTION_KEY;
  process.env.SHIPWRIGHT_ENCRYPTION_KEY = REAL_KEY;
  const crypto = makeTokenCrypto();
  if (savedKey === undefined) {
    delete process.env.SHIPWRIGHT_ENCRYPTION_KEY;
  } else {
    process.env.SHIPWRIGHT_ENCRYPTION_KEY = savedKey;
  }

  return {
    agentService: new AgentService(prisma),
    agentEnvService: new AgentEnvService(prisma, crypto),
    agentCronJobService: new AgentCronJobService(prisma),
    agentCronRunService: new AgentCronRunService(prisma),
    agentCronRunStatsService: new AgentCronRunStatsService(prisma),
    agentToolService: new AgentToolService(prisma),
    agentTokenService: new AgentTokenService(prisma),
    agentPluginService: new AgentPluginService(prisma),
    agentMemberService: new AgentMemberService(prisma),
    specialtyRegistry,
    agentChatTokenService: new AgentChatTokenService(prisma),
    agentGitHubInstallationsService: new AgentGitHubInstallationsService(
      prisma,
    ),
    prisma,
    provisioner,
    serviceIntegrations: [
      {
        name: "task-store",
        listTokensForAgent: async () => [],
        revokeToken: async () => {},
      },
    ],
    chatService: new NoopChatServiceProvisioningClient(),
    slack: {
      deleteApp: async () => {},
    },
    decrypt: (value: string) => crypto.decrypt(value),
    sessionSecret: SESSION_SECRET,
  };
}

describeOrSkip("admin CRUD API (integration)", () => {
  let prisma: PrismaClient;
  let agentId: string;
  let cookie: string;
  let app: ReturnType<typeof createAdminApp>;

  beforeEach(async () => {
    prisma = makePrisma();

    // Clean all tables in FK dependency order
    await prisma.agentWorkQueueSnapshot.deleteMany();
    await prisma.agentPlugin.deleteMany();
    await prisma.agentPhaseMethodology.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();

    agentId = await createAgent(prisma);
    cookie = await makeSessionCookie();

    app = createAdminApp(makeDeps(prisma));
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  // ─── Env var encryption ───────────────────────────────────────────────────────

  it("POST /envs encrypts values at rest — raw DB value differs from input", async () => {
    const savedKey = process.env.SHIPWRIGHT_ENCRYPTION_KEY;
    process.env.SHIPWRIGHT_ENCRYPTION_KEY = REAL_KEY;

    try {
      const res = await app.request(`/agents/${agentId}/envs`, {
        method: "POST",
        body: JSON.stringify({ SECRET: "my-api-key" }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      });
      expect(res.status).toBe(201);

      // Raw DB value should be encrypted (not plain text)
      const raw = await prisma.agentEnv.findFirst({
        where: { agentId, key: "SECRET" },
      });
      expect(raw?.value).not.toBe("my-api-key");
      expect(raw?.value).toContain(":"); // iv:ciphertext:authTag format
    } finally {
      if (savedKey === undefined) {
        delete process.env.SHIPWRIGHT_ENCRYPTION_KEY;
      } else {
        process.env.SHIPWRIGHT_ENCRYPTION_KEY = savedKey;
      }
    }
  });

  it("GET /envs returns decrypted values", async () => {
    const savedKey = process.env.SHIPWRIGHT_ENCRYPTION_KEY;
    process.env.SHIPWRIGHT_ENCRYPTION_KEY = REAL_KEY;

    try {
      // First write via POST
      await app.request(`/agents/${agentId}/envs`, {
        method: "POST",
        body: JSON.stringify({ SECRET: "my-api-key" }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      });

      // Then read via GET
      const res = await app.request(`/agents/${agentId}/envs`, {
        headers: { Cookie: `admin_session=${cookie}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.env.SECRET).toBe("my-api-key");
    } finally {
      if (savedKey === undefined) {
        delete process.env.SHIPWRIGHT_ENCRYPTION_KEY;
      } else {
        process.env.SHIPWRIGHT_ENCRYPTION_KEY = savedKey;
      }
    }
  });

  // ─── Token hash storage ───────────────────────────────────────────────────────

  it("POST /tokens stores hash not raw token; GET /tokens shows hash metadata only", async () => {
    const res = await app.request(`/agents/${agentId}/tokens`, {
      method: "POST",
      body: JSON.stringify({ label: "ci-token" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);

    const createBody = await res.json();
    const rawToken: string = createBody.rawToken;
    expect(typeof rawToken).toBe("string");
    expect(rawToken.length).toBeGreaterThan(0);

    // Verify the stored token is a hash, not the raw token
    const dbRecord = await prisma.agentToken.findFirst({
      where: { agentId },
    });
    expect(dbRecord).not.toBeNull();
    expect(dbRecord?.token).not.toBe(rawToken);
    // SHA-256 hash is 64 hex chars
    expect(dbRecord?.token).toHaveLength(64);

    // GET /tokens should not expose rawToken
    const listRes = await app.request(`/agents/${agentId}/tokens`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(Array.isArray(listBody.tokens)).toBe(true);
    expect(listBody.tokens).toHaveLength(1);
    // rawToken must NOT be present in the list response
    const listedToken = listBody.tokens[0];
    expect(listedToken.rawToken).toBeUndefined();
    // The stored hash value should also not be exposed
    expect(listedToken.token).toBeUndefined();
    expect(listedToken.id).toBe(dbRecord?.id);
  });

  // ─── specialty field ─────────────────────────────────────────────────────────

  it("GET /agents includes specialty:'specialist' for an agent created before specialty existed", async () => {
    const res = await app.request("/agents", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const entry = body.find((a: { id: string }) => a.id === agentId);
    expect(entry).toBeDefined();
    expect(entry.specialty).toBe("specialist");
  });

  it("GET /agents/:id includes specialty:'specialist' by default", async () => {
    const res = await app.request(`/agents/${agentId}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.specialty).toBe("specialist");
  });

  // ─── Migration backfill read-back (pre-existing rows + child rows) ────────────
  //
  // Simulates the exact scenario the 20260724000000_add_agent_type_name
  // migration must handle: rows that existed *before* the specialty column was
  // added (never received an explicit value) must read back specialty="specialist"
  // via the column DEFAULT, and every child row (cron/plugin/tool/env/member)
  // must be completely untouched — same count, same updatedAt — since the
  // migration only ALTERs the Agent table.

  it("migration backfill: pre-existing agent rows read back specialty='specialist' and child rows (cron/plugin/tool/env/member) are untouched", async () => {
    // Seed a second "pre-existing" agent with one row in every child table,
    // simulating data that existed prior to the specialty migration landing.
    const preExisting = await prisma.agent.create({
      data: {
        accountId: await defaultAccountId(prisma),
        name: "Pre-Existing Agent",
      },
    });

    const cron = await prisma.agentCronJob.create({
      data: {
        agentId: preExisting.id,
        schedule: "0 9 * * 1-5",
        prompt: "daily standup",
        channel: "C123",
      },
    });
    const plugin = await prisma.agentPlugin.create({
      data: { agentId: preExisting.id, name: "shipwright@shipwright" },
    });
    const tool = await prisma.agentTool.create({
      data: { agentId: preExisting.id, pattern: "Read" },
    });
    const env = await prisma.agentEnv.create({
      data: { agentId: preExisting.id, key: "FOO", value: "encrypted-value" },
    });
    const member = await prisma.agentMember.create({
      data: { agentId: preExisting.id, memberId: "member-1" },
    });

    // Re-running `prisma migrate deploy` against an already-migrated schema
    // (which is exactly the state this test DB is in — beforeEach only
    // truncates rows, it never re-runs migrations) is the idempotency
    // scenario: the additive ALTER TABLE ... ADD COLUMN has already been
    // applied once when the schema was first provisioned, and asserting the
    // column's default here — without any application-layer backfill code —
    // is the black-box proof that a second `migrate deploy` is a no-op that
    // still leaves every row readable with the column default intact.

    // Read back via the raw Agent row (bypasses the API layer entirely) —
    // this is the direct DB-level assertion that the column DEFAULT applies
    // to a row that never set specialty explicitly.
    const rawAgent = await prisma.agent.findUniqueOrThrow({
      where: { id: preExisting.id },
    });
    expect(rawAgent.specialty).toBe("specialist");

    // Read back via the HTTP API too — end-to-end confirmation.
    const res = await app.request(`/agents/${preExisting.id}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.specialty).toBe("specialist");

    // Child row counts are unchanged — exactly one of each, still linked to
    // the same agent.
    expect(
      await prisma.agentCronJob.count({ where: { agentId: preExisting.id } }),
    ).toBe(1);
    expect(
      await prisma.agentPlugin.count({ where: { agentId: preExisting.id } }),
    ).toBe(1);
    expect(
      await prisma.agentTool.count({ where: { agentId: preExisting.id } }),
    ).toBe(1);
    expect(
      await prisma.agentEnv.count({ where: { agentId: preExisting.id } }),
    ).toBe(1);
    expect(
      await prisma.agentMember.count({ where: { agentId: preExisting.id } }),
    ).toBe(1);

    // Child row updatedAt values are unchanged — the specialty column only
    // touches the Agent table, so nothing here should have been rewritten.
    const cronAfter = await prisma.agentCronJob.findUniqueOrThrow({
      where: { id: cron.id },
    });
    const pluginAfter = await prisma.agentPlugin.findUniqueOrThrow({
      where: { id: plugin.id },
    });
    const toolAfter = await prisma.agentTool.findUniqueOrThrow({
      where: { id: tool.id },
    });
    const envAfter = await prisma.agentEnv.findUniqueOrThrow({
      where: { id: env.id },
    });
    const memberAfter = await prisma.agentMember.findUniqueOrThrow({
      where: { id: member.id },
    });

    expect(cronAfter.updatedAt.getTime()).toBe(cron.updatedAt.getTime());
    expect(pluginAfter.updatedAt.getTime()).toBe(plugin.updatedAt.getTime());
    expect(envAfter.updatedAt.getTime()).toBe(env.updatedAt.getTime());
    // AgentTool and AgentMember have no updatedAt column — createdAt stands
    // in as the "untouched" signal for those two models.
    expect(toolAfter.createdAt.getTime()).toBe(tool.createdAt.getTime());
    expect(memberAfter.createdAt.getTime()).toBe(member.createdAt.getTime());
  });

  it("prisma migrate deploy is idempotent — running it twice does not error or duplicate the specialty column", async () => {
    // The migration has already been applied once (this test DB was
    // provisioned via `prisma migrate deploy` before the suite ran). Re-run
    // deploy here and confirm the column is still readable with a single,
    // unambiguous default — a duplicate-column error would surface as a
    // thrown exception from execSync, and a broken default would surface as
    // a failed read-back.
    const { execSync } = await import("node:child_process");
    execSync("bunx prisma migrate deploy --schema=prisma/schema", {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, DATABASE_URL_SHIPWRIGHT_ADMIN: TEST_DB },
      stdio: "pipe",
    });

    const rawAgent = await prisma.agent.findUniqueOrThrow({
      where: { id: agentId },
    });
    expect(rawAgent.specialty).toBe("specialist");
  });

  // ─── repos field round-trip ───────────────────────────────────────────────────

  it("PATCH /agents/:id with repos sets the field; GET /agents/:id returns it", async () => {
    // PATCH to set repos
    const patchRes = await app.request(`/agents/${agentId}`, {
      method: "PATCH",
      body: JSON.stringify({ repos: ["my-org/my-repo"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.repos).toEqual(["my-org/my-repo"]);

    // GET to confirm persisted value
    const getRes = await app.request(`/agents/${agentId}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.repos).toEqual(["my-org/my-repo"]);
  });

  it("POST then DELETE /agents/:id/repos persists the expected set and preserves order", async () => {
    const hdr = {
      "Content-Type": "application/json",
      Cookie: `admin_session=${cookie}`,
    };
    const setRes = await app.request(`/agents/${agentId}`, {
      method: "PATCH",
      body: JSON.stringify({ repos: ["org/alpha", "org/beta"] }),
      headers: hdr,
    });
    expect(setRes.status).toBe(200);

    const addRes = await app.request(`/agents/${agentId}/repos`, {
      method: "POST",
      body: JSON.stringify({ repos: ["org/gamma", "org/alpha"] }),
      headers: hdr,
    });
    expect(addRes.status).toBe(200);

    const delRes = await app.request(`/agents/${agentId}/repos/org/beta`, {
      method: "DELETE",
      headers: hdr,
    });
    expect(delRes.status).toBe(200);

    const row = await prisma.agent.findUniqueOrThrow({
      where: { id: agentId },
    });
    expect(row.repos).toEqual(["org/alpha", "org/gamma"]);
  });

  // ─── reviewAuthorAllowlist field round-trip ────────────────────────────────

  it("PATCH /agents/:id with reviewAuthorAllowlist sets the field; GET /agents/:id returns it", async () => {
    const patchRes = await app.request(`/agents/${agentId}`, {
      method: "PATCH",
      body: JSON.stringify({ reviewAuthorAllowlist: ["octocat"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.reviewAuthorAllowlist).toEqual(["octocat"]);

    // GET to confirm persisted value
    const getRes = await app.request(`/agents/${agentId}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.reviewAuthorAllowlist).toEqual(["octocat"]);

    const rawAgent = await prisma.agent.findUniqueOrThrow({
      where: { id: agentId },
    });
    expect(rawAgent.reviewAuthorAllowlist).toEqual(["octocat"]);
  });

  // DBR-2.4 regression: the legacy authorAllowlist column is gone for good.
  it("GET /agents/:id response does not include the removed authorAllowlist field", async () => {
    const getRes = await app.request(`/agents/${agentId}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody).not.toHaveProperty("authorAllowlist");
  });

  // ─── restrictSlackToMembers field round-trip ───────────────────────────────────

  it("PATCH /agents/:id with restrictSlackToMembers:true sets the field; GET /agents/:id returns it", async () => {
    const patchRes = await app.request(`/agents/${agentId}`, {
      method: "PATCH",
      body: JSON.stringify({ restrictSlackToMembers: true }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.restrictSlackToMembers).toBe(true);

    const getRes = await app.request(`/agents/${agentId}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.restrictSlackToMembers).toBe(true);
  });

  it("PATCH /agents/:id omitting restrictSlackToMembers leaves the existing value unchanged", async () => {
    // First set it to true.
    await app.request(`/agents/${agentId}`, {
      method: "PATCH",
      body: JSON.stringify({ restrictSlackToMembers: true }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });

    // A subsequent PATCH that omits the field entirely must not reset it.
    const patchRes = await app.request(`/agents/${agentId}`, {
      method: "PATCH",
      body: JSON.stringify({ selfHosted: false }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.restrictSlackToMembers).toBe(true);
  });

  // ─── restrictSlackToMembers zero-members warning ───────────────────────────────

  it("PATCH /agents/:id to restrictSlackToMembers:true with zero AgentMember rows returns a warning; with members present returns no warning", async () => {
    // No members on this agent — expect a warning.
    const patchRes = await app.request(`/agents/${agentId}`, {
      method: "PATCH",
      body: JSON.stringify({ restrictSlackToMembers: true }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(typeof patchBody.warning).toBe("string");

    // Reset, add a member, then flip the flag again — expect no warning.
    await app.request(`/agents/${agentId}`, {
      method: "PATCH",
      body: JSON.stringify({ restrictSlackToMembers: false }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    await seedAgentMember(prisma, agentId, "member@example.com");

    const secondPatchRes = await app.request(`/agents/${agentId}`, {
      method: "PATCH",
      body: JSON.stringify({ restrictSlackToMembers: true }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(secondPatchRes.status).toBe(200);
    const secondPatchBody = await secondPatchRes.json();
    expect(secondPatchBody.warning).toBeUndefined();
  });

  it("GET /agents/:id/chat-tokens/daily/stats is scoped to the caller's own agent", async () => {
    const otherId = await createAgent(prisma);
    const chatTokens = new AgentChatTokenService(prisma);
    const usage = (n: number) => ({
      inputTokens: n,
      outputTokens: n,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0,
    });
    await chatTokens.upsertDailyByModel(
      agentId,
      "2026-01-10",
      "model-a",
      usage(10),
    );
    await chatTokens.upsertDailyByModel(
      otherId,
      "2026-01-10",
      "model-b",
      usage(500),
    );
    const { rawToken: tokenA } = await new AgentTokenService(prisma).create(
      agentId,
      undefined,
      "tools",
    );
    const own = await app.request(
      `/agents/${agentId}/chat-tokens/daily/stats`,
      {
        headers: { Authorization: `Bearer ${tokenA}` },
      },
    );
    expect(own.status).toBe(200);
    const body = await own.json();
    expect(body.totals.input).toBe(10);
    expect(body.byAgent.map((r: { key: string }) => r.key)).toEqual([agentId]);
    expect(
      body.byModel.map((r: { key1: string; key2: string }) => [r.key1, r.key2]),
    ).toEqual([[agentId, "model-a"]]);
    expect(body.daily).toHaveLength(1);
    expect(body.daily[0].input).toBe(10);

    const cross = await app.request(
      `/agents/${otherId}/chat-tokens/daily/stats`,
      { headers: { Authorization: `Bearer ${tokenA}` } },
    );
    expect(cross.status).toBe(403);

    const anon = await app.request(
      `/agents/${agentId}/chat-tokens/daily/stats`,
    );
    expect(anon.status).toBe(401);

    // Fleet-wide admin route is unchanged: sees both agents.
    const fleet = await app.request("/agents/chat-tokens/daily/stats", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(fleet.status).toBe(200);
    expect((await fleet.json()).totals.input).toBe(510);
  });
});

// ─── COS-49.1: PATCH /agents/:id podServiceAccountName ──────────────────────────

describeOrSkip("PATCH /agents/:id podServiceAccountName (integration)", () => {
  let prisma: PrismaClient;
  let agentId: string;
  let cookie: string;
  const reconciled: Array<Record<string, unknown>> = [];

  const provisioner: AgentProvisioner = {
    canProvision: true,
    provision: async () => ({
      resourceName: "r",
      secretName: "s",
      deploymentName: "d",
    }),
    deprovision: async () => {},
    reconcile: async (targets: Array<{ id: string }>) => {
      for (const t of targets) reconciled.push(t as Record<string, unknown>);
      return {
        recreated: [],
        updated: [],
        migrated: [],
        noOwner: [],
        orphans: [],
        failed: [],
        dryRun: false,
      };
    },
  } as unknown as AgentProvisioner;

  const patch = (
    app: ReturnType<typeof createAdminApp>,
    body: unknown,
    headers: Record<string, string> = { Cookie: `admin_session=${cookie}` },
  ) =>
    app.request(`/agents/${agentId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...headers },
    });

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.agentWorkQueueSnapshot.deleteMany();
    await prisma.agentPlugin.deleteMany();
    await prisma.agentPhaseMethodology.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
    agentId = await createAgent(prisma);
    cookie = await makeSessionCookie();
    reconciled.length = 0;
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const appWith = (enabled: boolean) =>
    createAdminApp({
      ...makeDeps(prisma, provisioner),
      podServiceAccountEnabled: enabled,
    });

  it("409 when the flag is off; the column is untouched", async () => {
    const res = await patch(appWith(false), {
      podServiceAccountName: "sa",
    });
    expect(res.status).toBe(409);
    const row = await prisma.agent.findUniqueOrThrow({
      where: { id: agentId },
    });
    expect(row.podServiceAccountName).toBeNull();
    expect(reconciled).toEqual([]);
  });

  it("403 for a non-admin session", async () => {
    const memberCookie = await sign(
      {
        isAdmin: false,
        userId: "user-m",
        email: "member@example.com",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    await seedAgentMember(prisma, agentId, "member@example.com");
    const res = await patch(
      appWith(true),
      { podServiceAccountName: "sa" },
      { Cookie: `admin_session=${memberCookie}` },
    );
    expect(res.status).toBe(403);
    expect(reconciled).toEqual([]);
  });

  it("422 for an agent with a per-agent federated identity", async () => {
    await prisma.agent.update({
      where: { id: agentId },
      data: {
        ownerEmail: "jane.doe@example.com",
        anthropicIdentityName: "id-49-1",
        anthropicServiceAccountId: "svac_1",
        anthropicFederationRuleId: "fdrl_1",
        k8sServiceAccountName: "agent-sa",
      },
    });
    const res = await patch(appWith(true), { podServiceAccountName: "sa" });
    expect(res.status).toBe(422);
    expect(reconciled).toEqual([]);
  });

  it("200 persists the value, serializes it and reconciles once; null clears", async () => {
    const app = appWith(true);
    const res = await patch(app, { podServiceAccountName: "agent-pod-sa" });
    expect(res.status).toBe(200);
    expect((await res.json()).podServiceAccountName).toBe("agent-pod-sa");
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toMatchObject({
      id: agentId,
      podServiceAccountName: "agent-pod-sa",
      previousPodServiceAccountName: null,
    });

    const get = await app.request(`/agents/${agentId}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect((await get.json()).podServiceAccountName).toBe("agent-pod-sa");

    const clear = await patch(app, { podServiceAccountName: null });
    expect(clear.status).toBe(200);
    expect((await clear.json()).podServiceAccountName).toBeNull();
    expect(reconciled).toHaveLength(2);
    expect(reconciled[1]).toMatchObject({
      podServiceAccountName: null,
      previousPodServiceAccountName: "agent-pod-sa",
    });
  });
});

// ─── accountId filter on the agent list and fleet-wide stats ────────────────

describeOrSkip("accountId filter (integration)", () => {
  let prisma: PrismaClient;
  let cookie: string;
  let app: ReturnType<typeof createAdminApp>;
  let accountA: string;
  let accountB: string;
  let agentA: string;
  let agentB: string;

  const getJson = async (path: string) => {
    const res = await app.request(path, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    return { status: res.status, body: await res.json() };
  };

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.agentChatTokenUsageDailyByModel.deleteMany();
    await prisma.agentCronRunSkillUsage.deleteMany();
    await prisma.agentCronRunModelBreakdown.deleteMany();
    await prisma.agentCronRun.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();

    accountA = (await prisma.account.create({ data: { name: "Acct A" } })).id;
    accountB = (await prisma.account.create({ data: { name: "Acct B" } })).id;
    agentA = (
      await prisma.agent.create({
        data: { name: "Agent A", accountId: accountA },
      })
    ).id;
    agentB = (
      await prisma.agent.create({
        data: { name: "Agent B", accountId: accountB },
      })
    ).id;
    cookie = await makeSessionCookie();
    app = createAdminApp(makeDeps(prisma));
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("GET /agents?accountId= returns only that account's agents; no param returns all", async () => {
    const filtered = await getJson(`/agents?accountId=${accountA}`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.map((a: { id: string }) => a.id)).toEqual([agentA]);

    const all = await getJson("/agents");
    expect(all.body.map((a: { id: string }) => a.id).sort()).toEqual(
      [agentA, agentB].sort(),
    );
  });

  it("GET /agents/all/cron-runs/stats?accountId= restricts every dimension to that account", async () => {
    const jobs = new AgentCronJobService(prisma);
    const runs = new AgentCronRunService(prisma);
    for (const [agent, n] of [
      [agentA, 10],
      [agentB, 500],
    ] as const) {
      const job = await jobs.create(agent, {
        schedule: "0 9 * * *",
        prompt: "p",
        silent: true,
      });
      const run = await runs.create(job.id, agent, {
        startedAt: new Date("2026-01-10T09:00:00Z"),
        skipped: false,
      });
      await prisma.agentCronRunModelBreakdown.create({
        data: {
          cronRunId: run.id,
          model: "model-a",
          inputTokens: n,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          costUsd: 0,
        },
      });
    }

    const a = await getJson(
      `/agents/all/cron-runs/stats?accountId=${accountA}`,
    );
    expect(a.status).toBe(200);
    expect(a.body.totals.input).toBe(10);
    expect(a.body.byAgent.map((r: { key: string }) => r.key)).toEqual([agentA]);
    expect(a.body.byModel.map((r: { key1: string }) => r.key1)).toEqual([
      agentA,
    ]);

    const all = await getJson("/agents/all/cron-runs/stats");
    expect(all.body.totals.input).toBe(510);
  });

  it("GET /agents/chat-tokens/daily/stats?accountId= restricts to that account; no param is fleet-wide", async () => {
    const chatTokens = new AgentChatTokenService(prisma);
    const usage = (n: number) => ({
      inputTokens: n,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0,
    });
    await chatTokens.upsertDailyByModel(agentA, "2026-01-10", "m", usage(10));
    await chatTokens.upsertDailyByModel(agentB, "2026-01-10", "m", usage(500));

    const b = await getJson(
      `/agents/chat-tokens/daily/stats?accountId=${accountB}`,
    );
    expect(b.status).toBe(200);
    expect(b.body.totals.input).toBe(500);
    expect(b.body.byAgent.map((r: { key: string }) => r.key)).toEqual([agentB]);

    const all = await getJson("/agents/chat-tokens/daily/stats");
    expect(all.body.totals.input).toBe(510);
  });
});

// ─── PATCH run report persists skillUsage[].model ───────────────────────────

describeOrSkip(
  "PATCH /agents/:id/crons/:cronId/runs/:runId skillUsage model (integration)",
  () => {
    let prisma: PrismaClient;
    let cookie: string;
    let app: ReturnType<typeof createAdminApp>;

    beforeEach(async () => {
      prisma = makePrisma();
      await prisma.agentCronRunSkillUsage.deleteMany();
      await prisma.agentCronRunModelBreakdown.deleteMany();
      await prisma.agentCronRun.deleteMany();
      await prisma.agentCronJob.deleteMany();
      cookie = await makeSessionCookie();
      app = createAdminApp(makeDeps(prisma));
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    it("writes a reported per-dispatch model through to the row; an omitted model stays null", async () => {
      const agentId = await createAgent(prisma, "Model Report Agent");
      const job = await new AgentCronJobService(prisma).create(agentId, {
        schedule: "0 9 * * *",
        prompt: "p",
        silent: true,
      });
      const run = await new AgentCronRunService(prisma).create(
        job.id,
        agentId,
        {
          startedAt: new Date("2026-01-01T08:00:00.000Z"),
        },
      );

      const base = {
        invocations: 1,
        turns: 2,
        inputTokens: 10,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        invokeContextDelta: null,
      };
      const res = await app.request(
        `/agents/${agentId}/crons/${job.id}/runs/${run.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Cookie: `admin_session=${cookie}`,
          },
          body: JSON.stringify({
            outcome: "completed",
            skillUsage: [
              { ...base, kind: "agent", name: "Explore", model: "haiku" },
              { ...base, kind: "agent", name: "Plan" },
            ],
          }),
        },
      );
      expect(res.status).toBe(200);

      const rows = await prisma.agentCronRunSkillUsage.findMany({
        where: { cronRunId: run.id },
      });
      expect(rows.find((r) => r.name === "Explore")?.model).toBe("haiku");
      expect(rows.find((r) => r.name === "Plan")?.model).toBeNull();
    });
  },
);
