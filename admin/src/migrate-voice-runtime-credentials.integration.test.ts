/**
 * admin/src/migrate-voice-runtime-credentials.integration.test.ts
 * The voice key migration CLI against a real PostgreSQL DB with real
 * AES-256-GCM crypto: dry run writes nothing, apply copies GROQ_API_KEY and
 * ELEVENLABS_API_KEY into the record (ELEVENLABS_VOICE_ID and the Slack tokens
 * are left alone, the bundle is unchanged), verify passes once copied,
 * clear-bundle deletes the bundle copies the record holds (template-sourced
 * ones included), and rollback restores the record values into the bundle and
 * drops the rows. No key value ever appears in the output.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { runVoiceMigrationCli } from "./migrate-voice-runtime-credentials.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeSecretTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const VALUES = [
  "groq-gizmo-one",
  "xi-gizmo-one",
  "groq-gizmo-two",
  "groq-gizmo-two-newer",
  "xoxb-gizmo-one",
];

describeOrSkip("migrate-voice-runtime-credentials", () => {
  let prisma: PrismaClient;
  let envs: AgentEnvService;
  let record: AgentRuntimeCredentialService;
  let one: string;
  let two: string;
  let bare: string;
  let out: string[];
  let errs: string[];

  const run = (argv: string[]) =>
    runVoiceMigrationCli(argv, {
      db: prisma,
      keyHex: KEY,
      stdout: (l) => out.push(l),
      stderr: (l) => errs.push(l),
    });
  // Scoped to this file's agents so rows from other files never change counts.
  const runFor = async (argv: string[]) => {
    let code = 0;
    for (const a of [one, two, bare]) {
      code = Math.max(code, await run([...argv, "--agent", a]));
    }
    return code;
  };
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
    one = await mk("Voice Gizmo One");
    two = await mk("Voice Gizmo Two");
    bare = await mk("Voice Gizmo Bare");
    await envs.patch(one, {
      GROQ_API_KEY: "groq-gizmo-one",
      ELEVENLABS_API_KEY: "xi-gizmo-one",
      ELEVENLABS_VOICE_ID: "voice-kept",
      SLACK_BOT_TOKEN: "xoxb-gizmo-one",
    });
    await envs.patch(two, { GROQ_API_KEY: "groq-gizmo-two" });
    await record.set(two, { GROQ_API_KEY: "groq-gizmo-two-newer" });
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
    expect(await record.names(one)).toEqual([]);
    expectNoValues();
  });

  it("verify fails before apply and passes after; apply copies only the voice keys", async () => {
    expect(await runFor(["--verify"])).toBe(1);
    expect(await runFor(["--apply"])).toBe(0);
    expect(await record.resolve(one)).toEqual({
      ELEVENLABS_API_KEY: "xi-gizmo-one",
      GROQ_API_KEY: "groq-gizmo-one",
    });
    // The newer record value is kept; the bundle is unchanged.
    expect(await record.resolve(two)).toEqual({
      GROQ_API_KEY: "groq-gizmo-two-newer",
    });
    const bundle = await bundleOf(one);
    expect(bundle.GROQ_API_KEY).toBe("groq-gizmo-one");
    expect(bundle.ELEVENLABS_VOICE_ID).toBe("voice-kept");
    expect(await record.names(bare)).toEqual([]);

    out = [];
    expect(await runFor(["--verify"])).toBe(0);
    expect(await run(["--apply", "--agent", one])).toBe(0);
    expect(output()).toContain("copied: 0 token(s)");
    expectNoValues();
  });

  it("clear-bundle previews, then deletes bundle copies the record holds, template-sourced ones included", async () => {
    // A key a template wrote before the name was denylisted.
    await prisma.agentEnv.update({
      where: { agentId_key: { agentId: one, key: "GROQ_API_KEY" } },
      data: { source: "template" },
    });
    await runFor(["--apply"]);

    out = [];
    expect(await run(["--clear-bundle", "--agent", one])).toBe(0);
    expect((await bundleOf(one)).GROQ_API_KEY).toBe("groq-gizmo-one");

    expect(await run(["--clear-bundle", "--apply", "--agent", one])).toBe(0);
    const bundle = await bundleOf(one);
    expect(bundle.GROQ_API_KEY).toBeUndefined();
    expect(bundle.ELEVENLABS_API_KEY).toBeUndefined();
    expect(bundle.ELEVENLABS_VOICE_ID).toBe("voice-kept");
    expect(bundle.SLACK_BOT_TOKEN).toBe("xoxb-gizmo-one");
    expectNoValues();
  });

  it("rollback previews, then restores the bundle and drops the record rows", async () => {
    await runFor(["--apply"]);
    await record.set(one, { GROQ_API_KEY: "groq-gizmo-one-rotated" });

    out = [];
    expect(await runFor(["--rollback"])).toBe(0);
    expect(output()).toContain("ROLLBACK PREVIEW");
    expect(await record.names(one)).toEqual([
      "ELEVENLABS_API_KEY",
      "GROQ_API_KEY",
    ]);

    expect(
      await runFor(["--rollback", "--apply", "--confirm-image-rollback"]),
    ).toBe(0);
    expect(await record.names(one)).toEqual([]);
    expect(await record.names(two)).toEqual([]);
    const restored = await bundleOf(one);
    expect(restored.GROQ_API_KEY).toBe("groq-gizmo-one-rotated");
    expect(restored.ELEVENLABS_API_KEY).toBe("xi-gizmo-one");
    expect(restored.ELEVENLABS_VOICE_ID).toBe("voice-kept");
    expect((await bundleOf(two)).GROQ_API_KEY).toBe("groq-gizmo-two-newer");
    expect(output()).not.toContain("groq-gizmo-one-rotated");
    expectNoValues();
  });
});
