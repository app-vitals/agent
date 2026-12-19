/**
 * admin/src/migrate-task-store-admin-token-credential.integration.test.ts
 * The task-store admin token migration round trip against a real PostgreSQL
 * DB with real AES-256-GCM crypto: dry run, apply (no rotation, bundle kept),
 * verify, clear-bundle (separate flag, preview first), and rollback restoring
 * the bundle after it was cleared. No token value appears in the output.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { runTaskStoreAdminTokenMigrationCli } from "./migrate-task-store-admin-token-credential.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeSecretTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const NAME = "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN";
const VALUES = ["ts-admin-gizmo-one", "ts-admin-gizmo-two-newer"];

describeOrSkip("migrate-task-store-admin-token-credential", () => {
  let prisma: PrismaClient;
  let envs: AgentEnvService;
  let record: AgentRuntimeCredentialService;
  let one: string;
  let two: string;
  let out: string[];
  let errs: string[];

  const run = (argv: string[], agent: string) =>
    runTaskStoreAdminTokenMigrationCli([...argv, "--agent", agent], {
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
    await envs.patch(one, { [NAME]: "ts-admin-gizmo-one", OTHER: "kept" });
    await envs.patch(two, { [NAME]: "ts-admin-gizmo-two" });
    // A write through the record after the upgrade is newer than the bundle.
    await record.set(two, { [NAME]: "ts-admin-gizmo-two-newer" });
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { id: { in: [one, two] } } });
    await prisma.$disconnect();
  });

  it("round trips: dry run, apply, verify, clear-bundle, rollback", async () => {
    // Dry run writes nothing.
    expect(await run([], one)).toBe(0);
    expect(output()).toContain(`to copy: 1 token(s) for 1 agent(s): ${one}`);
    expect(await record.names(one)).toEqual([]);

    // Verify fails before apply, apply copies without rotation.
    expect(await run(["--verify"], one)).toBe(1);
    expect(await run(["--apply"], one)).toBe(0);
    expect(await record.resolve(one)).toEqual({ [NAME]: "ts-admin-gizmo-one" });
    expect((await bundleOf(one))[NAME]).toBe("ts-admin-gizmo-one");
    expect(await run(["--verify"], one)).toBe(0);

    // Clearing is its own flag; the preview writes nothing.
    expect(await run(["--clear-bundle"], one)).toBe(0);
    expect(output()).toContain("to clear: 1 bundle value(s)");
    expect((await bundleOf(one))[NAME]).toBe("ts-admin-gizmo-one");
    expect(await run(["--clear-bundle", "--apply"], one)).toBe(0);
    expect((await bundleOf(one))[NAME]).toBeUndefined();
    expect((await bundleOf(one)).OTHER).toBe("kept");
    expect(await record.resolve(one)).toEqual({ [NAME]: "ts-admin-gizmo-one" });
    // Verify still passes with the bundle cleared.
    expect(await run(["--verify"], one)).toBe(0);

    // Rollback restores the bundle after clearing and drops the record row.
    expect(
      await run(["--rollback", "--apply", "--confirm-image-rollback"], one),
    ).toBe(0);
    expect((await bundleOf(one))[NAME]).toBe("ts-admin-gizmo-one");
    expect(await record.names(one)).toEqual([]);

    for (const v of VALUES) expect(output()).not.toContain(v);
  });

  it("keeps a newer record value on apply and never clears a bundle the record lacks", async () => {
    expect(await run(["--apply"], two)).toBe(0);
    expect(await record.resolve(two)).toEqual({
      [NAME]: "ts-admin-gizmo-two-newer",
    });
    expect(output()).toContain("record kept");
    // Agent one has no record row, so clearing leaves its bundle copy.
    expect(await run(["--clear-bundle", "--apply"], one)).toBe(0);
    expect((await bundleOf(one))[NAME]).toBe("ts-admin-gizmo-one");
    for (const v of VALUES) expect(output()).not.toContain(v);
  });
});
