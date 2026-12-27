/**
 * admin/src/migrate-github-pat-runtime-credential.integration.test.ts
 * The one-shot GitHub PAT migration against a real PostgreSQL DB with real
 * AES-256-GCM crypto and the real credential route service.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { runGitHubPatMigrationCli } from "./migrate-github-pat-runtime-credential.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const PAT_A = "ghp-fake-widget-alpha";
const PAT_B = "ghp-fake-widget-beta";

describeOrSkip("GitHub PAT migration (integration)", () => {
  let prisma: PrismaClient;
  let envs: AgentEnvService;
  let record: AgentRuntimeCredentialService;
  let alpha: string;
  let beta: string;
  const output: string[] = [];

  async function createAgent(name: string, data: object = {}) {
    const agent = await prisma.agent.create({
      data: { accountId: await defaultAccountId(prisma), name, ...data },
    });
    return agent.id;
  }

  async function run(argv: string[], deps: Record<string, unknown> = {}) {
    const out: string[] = [];
    const code = await runGitHubPatMigrationCli(argv, {
      db: prisma,
      keyHex: KEY,
      stdout: (l) => out.push(l),
      stderr: (l) => out.push(l),
      ...deps,
    });
    output.push(...out);
    return { code, text: out.join("\n") };
  }

  const envPat = (agentId: string) => envs.getValue(agentId, "GH_TOKEN");
  const recordPat = async (agentId: string) =>
    (await record.resolve(agentId)).GH_TOKEN ?? null;

  beforeEach(async () => {
    output.length = 0;
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agent.deleteMany();
    envs = new AgentEnvService(prisma, makeTokenCrypto(KEY));
    record = new AgentRuntimeCredentialService(prisma, makeTokenCrypto(KEY));
    alpha = await createAgent("Alpha");
    beta = await createAgent("Beta");
    await envs.patch(alpha, { GH_TOKEN: PAT_A, WIDGET_MODE: "on" });
    await envs.patch(beta, { GH_TOKEN: PAT_B });
  });

  afterEach(async () => {
    for (const line of output) {
      expect(line).not.toContain(PAT_A);
      expect(line).not.toContain(PAT_B);
    }
    await prisma.agent.deleteMany();
    await prisma.$disconnect();
  });

  it("dry run lists the agents and writes nothing", async () => {
    const { code, text } = await run([]);
    expect(code).toBe(0);
    expect(text).toContain(alpha);
    expect(text).toContain(beta);
    expect(await prisma.agentRuntimeCredential.count()).toBe(0);
    expect(await envPat(alpha)).toBe(PAT_A);
  });

  it("migrates one agent: copy, verify, delete the env copy, roll back", async () => {
    expect((await run(["--apply", "--agent", alpha])).code).toBe(0);
    expect(await recordPat(alpha)).toBe(PAT_A);
    expect(await envPat(alpha)).toBe(PAT_A);
    expect(await recordPat(beta)).toBeNull();

    expect((await run(["--verify", "--agent", alpha])).code).toBe(0);
    // Beta has not been copied, so the whole fleet does not verify.
    expect((await run(["--verify"])).code).toBe(1);

    const preview = await run(["--delete-env", "--agent", alpha]);
    expect(preview.code).toBe(0);
    expect(await envPat(alpha)).toBe(PAT_A);

    expect(
      (await run(["--delete-env", "--apply", "--agent", alpha])).code,
    ).toBe(0);
    expect(await envPat(alpha)).toBeNull();
    expect(await recordPat(alpha)).toBe(PAT_A);
    expect((await envs.getByAgentId(alpha))?.env).toEqual({
      WIDGET_MODE: "on",
    });
    expect(await envPat(beta)).toBe(PAT_B);

    expect((await run(["--rollback", "--agent", alpha])).code).toBe(0);
    expect(await envPat(alpha)).toBeNull();

    expect((await run(["--rollback", "--apply", "--agent", alpha])).code).toBe(
      0,
    );
    expect(await envPat(alpha)).toBe(PAT_A);
    expect(await recordPat(alpha)).toBeNull();
    expect((await envs.getByAgentId(alpha))?.secretKeys).toContain("GH_TOKEN");
  });

  it("never overwrites a differing record value or deletes its env copy", async () => {
    await record.set(alpha, { GH_TOKEN: PAT_B });
    expect((await run(["--apply", "--agent", alpha])).code).toBe(1);
    expect(await recordPat(alpha)).toBe(PAT_B);
    expect(
      (await run(["--delete-env", "--apply", "--agent", alpha])).code,
    ).toBe(1);
    expect(await envPat(alpha)).toBe(PAT_A);
    expect((await run(["--verify", "--agent", alpha])).code).toBe(1);
  });

  it("does not delete an env copy that was never copied", async () => {
    expect(
      (await run(["--delete-env", "--apply", "--agent", alpha])).code,
    ).toBe(1);
    expect(await envPat(alpha)).toBe(PAT_A);
  });

  it("refuses an agent without a brokered gh or git route", async () => {
    const routes = { list: async () => [] };
    for (const argv of [
      ["--apply", "--agent", alpha],
      ["--delete-env", "--apply", "--agent", alpha],
    ]) {
      const { code, text } = await run(argv, { routes });
      expect(code).toBe(2);
      expect(text).toContain("refused");
    }
    expect(await recordPat(alpha)).toBeNull();
    expect(await envPat(alpha)).toBe(PAT_A);
  });

  it("keeps a self-hosted agent's env copy until its runtime is confirmed", async () => {
    await prisma.agent.update({
      where: { id: alpha },
      data: { selfHosted: true },
    });
    expect((await run(["--apply", "--agent", alpha])).code).toBe(0);
    expect(
      (await run(["--delete-env", "--apply", "--agent", alpha])).code,
    ).toBe(2);
    expect(await envPat(alpha)).toBe(PAT_A);

    const confirmed = await run([
      "--delete-env",
      "--apply",
      "--agent",
      alpha,
      "--runtime-reads-record",
    ]);
    expect(confirmed.code).toBe(0);
    expect(await envPat(alpha)).toBeNull();
    expect(await recordPat(alpha)).toBe(PAT_A);
  });

  it("judges an account image by its platform base version", async () => {
    const accountId = await defaultAccountId(prisma);
    const registry = await prisma.accountRegistry.create({
      data: { accountId, name: "pat-registry", host: "registry.example.com" },
    });
    const image = await prisma.accountImage.create({
      data: {
        accountId,
        registryId: registry.id,
        repository: "widgets/agent",
        tag: "1",
        platformBaseVersion: "5.31.0",
      },
    });
    await prisma.agent.update({
      where: { id: alpha },
      data: { imageId: image.id },
    });
    try {
      await run(["--apply", "--agent", alpha]);
      const refused = await run([
        "--delete-env",
        "--apply",
        "--agent",
        alpha,
        "--runtime-reads-record",
      ]);
      expect(refused.code).toBe(2);
      expect(await envPat(alpha)).toBe(PAT_A);
    } finally {
      await prisma.agent.deleteMany();
      await prisma.accountImage.delete({ where: { id: image.id } });
      await prisma.accountRegistry.delete({ where: { id: registry.id } });
    }
  });

  it("reports an unknown agent id without echoing it", async () => {
    const { code, text } = await run(["--apply", "--agent", PAT_A]);
    expect(code).toBe(2);
    expect(text).not.toContain(PAT_A);
  });

  it("applies to every agent when none is named", async () => {
    expect((await run(["--apply"])).code).toBe(0);
    expect(await recordPat(alpha)).toBe(PAT_A);
    expect(await recordPat(beta)).toBe(PAT_B);
    expect((await run(["--verify"])).code).toBe(0);
    expect((await run(["--delete-env", "--apply"])).code).toBe(0);
    expect(await envPat(alpha)).toBeNull();
    expect(await envPat(beta)).toBeNull();
  });
});
