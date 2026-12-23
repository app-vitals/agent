/**
 * admin/src/secret-crypto-report.integration.test.ts
 *
 * The secret crypto report CLI against real Postgres: a dry run writes
 * nothing, --apply re-encrypts plaintext rows (string columns, the template
 * item payload property and the MCP credentials string) and verifies them, a
 * second run finds nothing, undecryptable rows are reported and left alone, a
 * failing batch rolls back entirely, and a missing key refuses before any
 * write. No test output may contain a stored value.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import {
  applySecretReencrypt,
  runSecretCryptoReportCli,
  scanSecretStores,
} from "./secret-crypto-report.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "ab".repeat(32);
const OTHER_KEY = "cd".repeat(32);
const PLAIN_ENV = "plain-env-value-1";
const PLAIN_TEMPLATE = "plain-template-value-1";
const PLAIN_CREDS = '{"TOKEN":"plain-cred-value"}';
const PLAIN_APP = "plain-app-key-1";
const LOST = encrypt("lost-value", OTHER_KEY);

describeOrSkip("secret crypto report (integration)", () => {
  let prisma: PrismaClient;
  let out: string[];
  let errs: string[];

  const run = (argv: string[], over: { keyHex?: string } = {}) =>
    runSecretCryptoReportCli(argv, {
      db: prisma,
      keyHex: KEY,
      ...over,
      stdout: (l) => out.push(l),
      stderr: (l) => errs.push(l),
    });
  const allOutput = () => [...out, ...errs].join("\n");

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    out = [];
    errs = [];
    await prisma.mcpOAuthConnection.deleteMany();
    await prisma.agentMcpServer.deleteMany();
    await prisma.agentCredentialRoute.deleteMany();
    await prisma.agentGitHubApp.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentTemplateItem.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.agent.deleteMany();
    const accountId = await defaultAccountId(prisma);
    await prisma.agent.create({
      data: { id: "agent-a", name: "a", accountId },
    });
    await prisma.agent.create({
      data: { id: "agent-b", name: "b", accountId },
    });
    const template = await prisma.agentTemplate.create({
      data: { accountId },
    });
    await prisma.agentEnv.createMany({
      data: [
        { id: "env-plain", agentId: "agent-a", key: "K1", value: PLAIN_ENV },
        {
          id: "env-enc",
          agentId: "agent-a",
          key: "K2",
          value: encrypt("x", KEY),
        },
        { id: "env-empty", agentId: "agent-a", key: "K3", value: "" },
      ],
    });
    await prisma.agentTemplateItem.createMany({
      data: [
        {
          id: "item-env",
          templateId: template.id,
          kind: "env",
          key: "E",
          payload: { value: PLAIN_TEMPLATE, secret: true },
        },
        {
          id: "item-setting",
          templateId: template.id,
          kind: "setting",
          key: "S",
          payload: { value: true },
        },
      ],
    });
    await prisma.agentGitHubApp.create({
      data: {
        id: "app-1",
        agentId: "agent-b",
        appId: "1",
        privateKeyEncrypted: PLAIN_APP,
      },
    });
    await prisma.agentMcpServer.create({
      data: {
        id: "mcp-1",
        agentId: "agent-b",
        name: "m",
        transport: "http",
        credentialsEncrypted: PLAIN_CREDS,
        credentialKeys: ["TOKEN"],
      },
    });
    await prisma.mcpOAuthConnection.create({
      data: {
        id: "oauth-1",
        serverId: "mcp-1",
        issuer: "https://issuer.example",
        clientId: "c",
        accessTokenEncrypted: LOST,
      },
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("dry run reports every class, lists undecryptable by id, writes nothing, exits 1", async () => {
    const code = await run([]);
    expect(code).toBe(1);
    const text = out.join("\n");
    expect(text).toContain(
      "AgentEnv.value: empty 1, decryptable 1, undecryptable 0, plaintext 1",
    );
    expect(text).toContain(
      "AgentTemplateItem.payload: empty 0, decryptable 0, undecryptable 0, plaintext 1",
    );
    expect(text).toContain("AgentMcpServer.credentialsEncrypted:");
    expect(text).toContain("McpOAuthConnection.accessTokenEncrypted:");
    expect(text).toContain("undecryptable row oauth-1, agent agent-b");
    expect(
      (await prisma.agentEnv.findUniqueOrThrow({ where: { id: "env-plain" } }))
        .value,
    ).toBe(PLAIN_ENV);
    for (const v of [PLAIN_ENV, PLAIN_TEMPLATE, PLAIN_CREDS, PLAIN_APP, LOST]) {
      expect(allOutput()).not.toContain(v);
    }
  });

  it("dry run exits 0 on a clean database", async () => {
    await prisma.mcpOAuthConnection.deleteMany();
    await prisma.agentEnv.deleteMany({ where: { id: "env-plain" } });
    await prisma.agentTemplateItem.deleteMany({ where: { id: "item-env" } });
    await prisma.agentGitHubApp.deleteMany();
    await prisma.agentMcpServer.deleteMany();
    expect(await run([])).toBe(0);
    expect(out.join("\n")).toContain("OK:");
  });

  it("apply re-encrypts plaintext rows, verifies, leaves the rest alone and is idempotent", async () => {
    const untouchedOauth = await prisma.mcpOAuthConnection.findUniqueOrThrow({
      where: { id: "oauth-1" },
    });
    const code = await run(["--apply"]);
    expect(code).toBe(1); // the undecryptable row remains
    expect(out.join("\n")).toContain("re-encrypted: 4");

    const env = await prisma.agentEnv.findUniqueOrThrow({
      where: { id: "env-plain" },
    });
    expect(env.value).not.toBe(PLAIN_ENV);
    expect(decrypt(env.value, KEY)).toBe(PLAIN_ENV);
    const item = await prisma.agentTemplateItem.findUniqueOrThrow({
      where: { id: "item-env" },
    });
    const payload = item.payload as { value: string; secret: boolean };
    expect(payload.secret).toBe(true);
    expect(decrypt(payload.value, KEY)).toBe(PLAIN_TEMPLATE);
    const setting = await prisma.agentTemplateItem.findUniqueOrThrow({
      where: { id: "item-setting" },
    });
    expect(setting.payload).toEqual({ value: true });
    const mcp = await prisma.agentMcpServer.findUniqueOrThrow({
      where: { id: "mcp-1" },
    });
    expect(decrypt(mcp.credentialsEncrypted as string, KEY)).toBe(PLAIN_CREDS);
    const app = await prisma.agentGitHubApp.findUniqueOrThrow({
      where: { id: "app-1" },
    });
    expect(decrypt(app.privateKeyEncrypted, KEY)).toBe(PLAIN_APP);
    expect(
      await prisma.mcpOAuthConnection.findUniqueOrThrow({
        where: { id: "oauth-1" },
      }),
    ).toEqual(untouchedOauth);
    for (const v of [PLAIN_ENV, PLAIN_TEMPLATE, PLAIN_CREDS, PLAIN_APP, LOST]) {
      expect(allOutput()).not.toContain(v);
    }

    out = [];
    expect(await run(["--apply"])).toBe(1);
    expect(out.join("\n")).toContain("re-encrypted: 0");
    const again = await prisma.agentEnv.findUniqueOrThrow({
      where: { id: "env-plain" },
    });
    expect(again.value).toBe(env.value);
  });

  it("a second apply on a clean database exits 0", async () => {
    await prisma.mcpOAuthConnection.deleteMany();
    expect(await run(["--apply"])).toBe(0);
    out = [];
    expect(await run(["--apply"])).toBe(0);
    expect(out.join("\n")).toContain("re-encrypted: 0");
  });

  it("a failing batch rolls back all of its writes and is reported by label", async () => {
    await prisma.agentEnv.create({
      data: { id: "env-plain-2", agentId: "agent-a", key: "K4", value: "p2" },
    });
    let writes = 0;
    const code = await runSecretCryptoReportCli(["--apply"], {
      db: prisma,
      keyHex: KEY,
      batchSize: 10,
      hooks: {
        afterWrite: (label) => {
          if (label.startsWith("AgentEnv.value#") && ++writes === 2) {
            throw new Error(`boom ${PLAIN_ENV}`);
          }
        },
      },
      stdout: (l) => out.push(l),
      stderr: (l) => errs.push(l),
    });
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("FAILED batch");
    expect(out.join("\n")).toContain("AgentEnv.value#env-plain");
    expect(allOutput()).not.toContain(`${PLAIN_ENV}\n`);
    expect(allOutput()).not.toContain("boom");
    const rows = await prisma.agentEnv.findMany({
      where: { id: { in: ["env-plain", "env-plain-2"] } },
    });
    expect(rows.map((r) => r.value).sort()).toEqual([PLAIN_ENV, "p2"].sort());
    // Other stores' batches still applied.
    const app = await prisma.agentGitHubApp.findUniqueOrThrow({
      where: { id: "app-1" },
    });
    expect(app.privateKeyEncrypted).not.toBe(PLAIN_APP);
  });

  it("a failure in a single-row batch rolls back just that write", async () => {
    const report = await applySecretReencrypt(prisma, {
      keyHex: KEY,
      hooks: {
        afterWrite: (label) => {
          if (label.startsWith("AgentGitHubApp.")) throw new Error("verify");
        },
      },
    });
    expect(report.failedBatches.flatMap((f) => f.labels)).toContain(
      "AgentGitHubApp.privateKeyEncrypted#app-1",
    );
    const app = await prisma.agentGitHubApp.findUniqueOrThrow({
      where: { id: "app-1" },
    });
    expect(app.privateKeyEncrypted).toBe(PLAIN_APP);
  });

  it("refuses --apply without a valid key and writes nothing", async () => {
    for (const keyHex of [undefined, "", "short", "g".repeat(64)]) {
      errs = [];
      expect(await run(["--apply"], { keyHex })).toBe(2);
      expect(errs.join("\n")).toContain("REFUSED");
    }
    expect(
      (await prisma.agentEnv.findUniqueOrThrow({ where: { id: "env-plain" } }))
        .value,
    ).toBe(PLAIN_ENV);
  });

  it("scans in several pages", async () => {
    const report = await scanSecretStores(prisma, {
      keyHex: KEY,
      batchSize: 1,
    });
    const env = report.stores.find((s) => s.model === "AgentEnv");
    expect(env?.counts).toEqual({
      empty: 1,
      decryptable: 1,
      undecryptable: 0,
      plaintext: 1,
    });
  });
});
