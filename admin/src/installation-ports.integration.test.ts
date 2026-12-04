/**
 * admin/src/installation-ports.integration.test.ts
 * Integration tests for the Prisma-backed agent and audit adapters against a
 * real DB.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import {
  PrismaInstallationAgents,
  PrismaInstallationAudit,
} from "./installation-ports.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { identityCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("installation ports (integration)", () => {
  let prisma: PrismaClient;

  const env = () => new AgentEnvService(prisma, identityCrypto);

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.gitHubReconcileAudit.deleteMany();
    await prisma.agentGitHubInstallationsSnapshot.deleteMany();
    await prisma.agentWorkQueueSnapshot.deleteMany();
    await prisma.agentChatTokenUsageDailyByModel.deleteMany();
    await prisma.agentCronRun.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agentGitHubApp.deleteMany();
    await prisma.agent.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const addApp = (
    agentId: string,
    appId: string,
    over: {
      slug?: string | null;
      clientId?: string | null;
      priority?: number;
      createdAt?: Date;
    } = {},
  ) =>
    prisma.agentGitHubApp.create({
      data: {
        agentId,
        appId,
        privateKeyEncrypted: "ciphertext",
        slug: over.slug ?? null,
        clientId: over.clientId ?? null,
        priority: over.priority ?? 0,
        ...(over.createdAt ? { createdAt: over.createdAt } : {}),
      },
    });

  it("falls back to the stored GH_APP_ID as a single app and writes repos", async () => {
    const a = await prisma.agent.create({
      data: { name: "A", repos: ["acme/a"], githubUsername: "dev" },
    });
    const agents = new PrismaInstallationAgents(prisma, env());
    const none = await agents.get(a.id);
    expect(none?.appId).toBeUndefined();
    expect(none?.apps).toBeUndefined();
    await env().patch(a.id, { GH_APP_ID: "42", GH_APP_SLUG: "env-app" });
    expect(await agents.get(a.id)).toMatchObject({
      id: a.id,
      repos: ["acme/a"],
      githubUsername: "dev",
      appId: 42,
      slug: "env-app",
      apps: [{ appId: 42, slug: "env-app" }],
    });
    await agents.setRepos(a.id, ["acme/b"]);
    expect((await agents.get(a.id))?.repos).toEqual(["acme/b"]);
    expect(await agents.get("missing")).toBeNull();
  });

  it("resolves every app from the agent's GitHub apps table in priority order", async () => {
    const a = await prisma.agent.create({ data: { name: "A", repos: [] } });
    // The table is authoritative once it has rows: the env app is ignored.
    await env().patch(a.id, { GH_APP_ID: "999" });
    await addApp(a.id, "300", { priority: 2, slug: "third-app" });
    await addApp(a.id, "100", {
      priority: 0,
      clientId: "Iv1.first",
      slug: "first-app",
    });
    await addApp(a.id, "200", { priority: 1, clientId: "bad client/id" });
    const rec = await new PrismaInstallationAgents(prisma, env()).get(a.id);
    expect(rec?.apps).toEqual([
      { appId: 100, clientId: "Iv1.first", slug: "first-app" },
      // A malformed client id is dropped, like a malformed env value.
      { appId: 200 },
      { appId: 300, slug: "third-app" },
    ]);
    // The primary (highest-priority) app keeps the single-app fields.
    expect(rec).toMatchObject({
      appId: 100,
      clientId: "Iv1.first",
      slug: "first-app",
    });
  });

  it("an agent with one table app resolves exactly as its GH_APP_ID did", async () => {
    const viaEnv = await prisma.agent.create({
      data: { name: "E", repos: [] },
    });
    await env().patch(viaEnv.id, {
      GH_APP_ID: "42",
      GH_APP_CLIENT_ID: "Iv1.one",
      GH_APP_SLUG: "one-app",
    });
    const viaTable = await prisma.agent.create({
      data: { name: "T", repos: [] },
    });
    await addApp(viaTable.id, "42", { clientId: "Iv1.one", slug: "one-app" });
    const agents = new PrismaInstallationAgents(prisma, env());
    const withoutId = async (id: string) => {
      const rec = await agents.get(id);
      return { ...rec, id: "" };
    };
    const fromEnv = await withoutId(viaEnv.id);
    const fromTable = await withoutId(viaTable.id);
    expect(fromTable).toEqual(fromEnv);
  });

  it("writes one audit row per entry and returns its id", async () => {
    const a = await prisma.agent.create({ data: { name: "A", repos: [] } });
    const audit = new PrismaInstallationAudit(prisma);
    const id = await audit.write({
      agentId: a.id,
      caller: "dan@x.io",
      planHash: "direct:add",
      diff: {
        installationAdds: ["acme/c"],
        installationRemoves: [],
        configAdds: [],
        configRemoves: [],
      },
      result: { status: "applied" },
    });
    const rows = await prisma.gitHubReconcileAudit.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      agentId: a.id,
      caller: "dan@x.io",
      planHash: "direct:add",
      result: { status: "applied" },
    });
  });
});
