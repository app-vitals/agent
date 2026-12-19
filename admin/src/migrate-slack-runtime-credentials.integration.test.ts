/**
 * admin/src/migrate-slack-runtime-credentials.integration.test.ts
 * The Slack token migration CLI against a real PostgreSQL DB with real
 * AES-256-GCM crypto: dry run writes nothing, apply copies the bundle tokens
 * into the record without rotating them (the bundle is unchanged and a newer
 * record value is kept), verify passes only once every token is copied, and
 * rollback restores the record values into the bundle and drops the record
 * rows. No token value ever appears in the output.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { runSlackMigrationCli } from "./migrate-slack-runtime-credentials.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeSecretTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const VALUES = [
  "xoxb-gizmo-one",
  "xapp-gizmo-one",
  "xoxb-gizmo-two",
  "xoxb-gizmo-two-newer",
];

describeOrSkip("migrate-slack-runtime-credentials", () => {
  let prisma: PrismaClient;
  let envs: AgentEnvService;
  let record: AgentRuntimeCredentialService;
  let one: string;
  let two: string;
  let bare: string;
  let out: string[];
  let errs: string[];

  // Every run is scoped to this file's agents (--agent), so rows other test
  // files leave in the shared database never change the counts.
  const runFor = async (argv: string[], agents = [one, two, bare]) => {
    let code = 0;
    for (const a of agents) {
      code = Math.max(code, await run([...argv, "--agent", a]));
    }
    return code;
  };
  const run = (argv: string[]) =>
    runSlackMigrationCli(argv, {
      db: prisma,
      keyHex: KEY,
      stdout: (l) => out.push(l),
      stderr: (l) => errs.push(l),
    });
  const output = () => [...out, ...errs].join("\n");
  const bundleOf = async (agentId: string) =>
    (await envs.getConfigBundle(agentId))?.env ?? {};

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const crypto = makeSecretTokenCrypto({ key: KEY, env: {} });
    envs = new AgentEnvService(prisma, crypto);
    record = new AgentRuntimeCredentialService(prisma, crypto);
    out = [];
    errs = [];
    const accountId = await defaultAccountId(prisma);
    const mk = async (name: string) =>
      (await prisma.agent.create({ data: { accountId, name } })).id;
    one = await mk("Gizmo One");
    two = await mk("Gizmo Two");
    bare = await mk("Gizmo Bare");
    await envs.patch(one, {
      SLACK_BOT_TOKEN: "xoxb-gizmo-one",
      SLACK_APP_TOKEN: "xapp-gizmo-one",
      OTHER_SETTING: "kept",
    });
    await envs.patch(two, { SLACK_BOT_TOKEN: "xoxb-gizmo-two" });
    // A Slack connect after the upgrade already wrote a newer bot token.
    await record.set(two, { SLACK_BOT_TOKEN: "xoxb-gizmo-two-newer" });
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { id: { in: [one, two, bare] } } });
    await prisma.$disconnect();
  });

  const expectNoValues = () => {
    for (const v of VALUES) expect(output()).not.toContain(v);
  };

  it("dry run reports what would be copied and writes nothing", async () => {
    expect(await run(["--agent", one])).toBe(0);
    expect(output()).toContain(`to copy: 2 token(s) for 1 agent(s): ${one}`);
    expect(await run(["--agent", two])).toBe(0);
    expect(output()).toContain(`record kept): 1 agent(s): ${two}`);
    expect(await record.names(one)).toEqual([]);
    expectNoValues();
  });

  it("verify fails before apply and passes after; apply copies without rotation", async () => {
    expect(await runFor(["--verify"])).toBe(1);
    expect(await runFor(["--apply"])).toBe(0);
    expect(output()).toContain(`copied: 2 token(s) for 1 agent(s): ${one}`);

    expect(await record.resolve(one)).toEqual({
      SLACK_APP_TOKEN: "xapp-gizmo-one",
      SLACK_BOT_TOKEN: "xoxb-gizmo-one",
    });
    // The newer record value is kept; the bundle is unchanged.
    expect(await record.resolve(two)).toEqual({
      SLACK_BOT_TOKEN: "xoxb-gizmo-two-newer",
    });
    expect((await bundleOf(one)).SLACK_BOT_TOKEN).toBe("xoxb-gizmo-one");
    expect(await record.names(bare)).toEqual([]);

    out = [];
    expect(await runFor(["--verify"])).toBe(0);
    // Idempotent: a second apply copies nothing.
    expect(await run(["--apply", "--agent", one])).toBe(0);
    expect(output()).toContain("copied: 0 token(s)");
    expectNoValues();
  });

  it("--agent limits the run to one agent", async () => {
    await envs.patch(bare, { SLACK_APP_TOKEN: "xapp-gizmo-bare" });
    expect(await run(["--apply", "--agent", bare])).toBe(0);
    expect(await record.names(bare)).toEqual(["SLACK_APP_TOKEN"]);
    expect(await record.names(one)).toEqual([]);
  });

  it("rollback previews, then restores the bundle from the record and drops the record rows", async () => {
    await runFor(["--apply"]);
    // The record changed after the migration (a reinstall); the bundle is stale.
    await record.set(one, { SLACK_BOT_TOKEN: "xoxb-gizmo-one-reinstalled" });
    await envs.deleteKey(one, "SLACK_APP_TOKEN");

    out = [];
    expect(await runFor(["--rollback"])).toBe(0);
    expect(output()).toContain("ROLLBACK PREVIEW");
    expect(await record.names(one)).toEqual([
      "SLACK_APP_TOKEN",
      "SLACK_BOT_TOKEN",
    ]);

    expect(
      await runFor(["--rollback", "--apply", "--confirm-image-rollback"]),
    ).toBe(0);
    expect(await record.names(one)).toEqual([]);
    expect(await record.names(two)).toEqual([]);
    const restored = await bundleOf(one);
    expect(restored.SLACK_BOT_TOKEN).toBe("xoxb-gizmo-one-reinstalled");
    expect(restored.SLACK_APP_TOKEN).toBe("xapp-gizmo-one");
    expect(restored.OTHER_SETTING).toBe("kept");
    expect((await bundleOf(two)).SLACK_BOT_TOKEN).toBe("xoxb-gizmo-two-newer");
    const rows = await prisma.agentEnv.findMany({
      where: {
        agentId: one,
        key: { in: ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"] },
      },
    });
    expect(rows.every((r) => r.secret)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("xoxb-gizmo-one-reinstalled");
    expect(output()).not.toContain("xoxb-gizmo-one-reinstalled");
    expectNoValues();
  });

  it("an agent whose Slack row cannot be decrypted is reported and left alone", async () => {
    await prisma.agentEnv.update({
      where: { agentId_key: { agentId: one, key: "SLACK_BOT_TOKEN" } },
      data: { value: "plaintext-shaped-gizmo" },
    });
    expect(await run(["--apply", "--agent", one])).toBe(1);
    expect(output()).toContain(`undecryptable (skipped): 1 agent(s): ${one}`);
    expect(output()).not.toContain("plaintext-shaped-gizmo");
    expect(await record.names(one)).toEqual([]);
  });
});
