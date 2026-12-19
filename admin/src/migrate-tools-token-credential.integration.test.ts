/**
 * admin/src/migrate-tools-token-credential.integration.test.ts
 * The tools token migration round trip against a real PostgreSQL DB with real
 * AES-256-GCM crypto: dry run, apply (no rotation, bundle kept), verify,
 * clear-bundle (separate flag, preview first), and rollback restoring the
 * bundle after it was cleared. The token still validates after every step
 * (it is never rotated) and no token value appears in the output.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import {
  AgentToolsTokenService,
  TOOLS_TOKEN_ENV_KEY,
} from "./agent-tools-token.ts";
import { runToolsTokenMigrationCli } from "./migrate-tools-token-credential.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeSecretTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const NAME = TOOLS_TOKEN_ENV_KEY;

describeOrSkip("migrate-tools-token-credential", () => {
  let prisma: PrismaClient;
  let envs: AgentEnvService;
  let record: AgentRuntimeCredentialService;
  let tokens: AgentTokenService;
  let legacy: string;
  let fresh: string;
  let legacyToken: string;
  let out: string[];
  let errs: string[];

  const run = (argv: string[], agent: string) =>
    runToolsTokenMigrationCli([...argv, "--agent", agent], {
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
    tokens = new AgentTokenService(prisma);
    out = [];
    errs = [];
    const accountId = await defaultAccountId(prisma);
    const mk = async (name: string) =>
      (await prisma.agent.create({ data: { accountId, name } })).id;
    legacy = await mk("Widget Legacy");
    fresh = await mk("Widget Fresh");
    // An agent provisioned before the record: its token is in the bundle.
    legacyToken = (await tokens.create(legacy, "tools (auto)", "tools"))
      .rawToken;
    await envs.patch(legacy, { [NAME]: legacyToken, OTHER: "kept" });
    // An agent provisioned after: the token is minted into the record only.
    await new AgentToolsTokenService(tokens, record, console).ensureToolsToken(
      fresh,
    );
  });

  afterEach(async () => {
    await prisma.agentToken.deleteMany({
      where: { agentId: { in: [legacy, fresh] } },
    });
    await prisma.agent.deleteMany({ where: { id: { in: [legacy, fresh] } } });
    await prisma.$disconnect();
  });

  it("round trips: dry run, apply, verify, clear-bundle, rollback", async () => {
    // Dry run writes nothing.
    expect(await run([], legacy)).toBe(0);
    expect(output()).toContain(`to copy: 1 token(s) for 1 agent(s): ${legacy}`);
    expect(await record.names(legacy)).toEqual([]);

    // Verify fails before apply; apply copies without rotation.
    expect(await run(["--verify"], legacy)).toBe(1);
    expect(await run(["--apply"], legacy)).toBe(0);
    expect(await record.resolve(legacy)).toEqual({ [NAME]: legacyToken });
    expect((await bundleOf(legacy))[NAME]).toBe(legacyToken);
    expect(await run(["--verify"], legacy)).toBe(0);
    expect(await tokens.validate(legacyToken)).toEqual({
      agentId: legacy,
      kind: "tools",
    });

    // Clearing is its own flag; the preview writes nothing.
    expect(await run(["--clear-bundle"], legacy)).toBe(0);
    expect(output()).toContain("to clear: 1 bundle value(s)");
    expect((await bundleOf(legacy))[NAME]).toBe(legacyToken);
    expect(await run(["--clear-bundle", "--apply"], legacy)).toBe(0);
    expect((await bundleOf(legacy))[NAME]).toBeUndefined();
    expect((await bundleOf(legacy)).OTHER).toBe("kept");
    expect(await record.resolve(legacy)).toEqual({ [NAME]: legacyToken });
    expect(await run(["--verify"], legacy)).toBe(0);

    // Rollback restores the bundle value and drops the record row.
    expect(await run(["--rollback"], legacy)).toBe(0);
    expect(await record.names(legacy)).toEqual([NAME]);
    expect(
      await run(["--rollback", "--apply", "--confirm-image-rollback"], legacy),
    ).toBe(0);
    expect((await bundleOf(legacy))[NAME]).toBe(legacyToken);
    expect(await record.names(legacy)).toEqual([]);

    expect(output()).not.toContain(legacyToken);
  });

  it("has nothing to copy for a new agent, whose token is record-only", async () => {
    expect((await bundleOf(fresh))[NAME]).toBeUndefined();
    const [minted] = Object.values(await record.resolve(fresh));
    expect(await run(["--verify"], fresh)).toBe(0);
    expect(output()).toContain("missing from the record: 0 token(s)");
    expect(await run(["--clear-bundle", "--apply"], fresh)).toBe(0);
    expect(await record.resolve(fresh)).toEqual({ [NAME]: minted });
    expect(output()).not.toContain(minted as string);
  });
});
