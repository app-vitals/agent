/**
 * admin/src/migrate-credential-route-sources.integration.test.ts
 * The route source migration CLI against a real PostgreSQL DB with real
 * AES-256-GCM crypto: dry run writes nothing, apply switches agent-env routes
 * to literals and verifies them, --clear removes the env var only when asked
 * and only once no agent-env route uses it, and rollback restores the route
 * source and the env var, including after a clear. No value reaches the output.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentEnvService } from "./agent-envs.ts";
import {
  runRouteMigration,
  runRouteMigrationCli,
} from "./migrate-credential-route-sources.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeSecretTokenCrypto, type TokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const OTHER_KEY =
  "0000000000000000000000000000000000000000000000000000000000000002";
const VALUES = [
  "tok-widget-one",
  "tok-widget-two",
  "tok-widget-lit",
  "tok-widget-tpl",
  "tok-shared-one",
  "tok-shared-two",
];
const POLICY = { methods: ["GET"], paths: ["/**"] };

describeOrSkip("migrate-credential-route-sources", () => {
  let prisma: PrismaClient;
  let envs: AgentEnvService;
  let routes: AgentCredentialRouteService;
  let one: string;
  let two: string;
  let out: string[];
  let errs: string[];

  let crypto: TokenCrypto;
  /** Pass agent null to run over every agent (no --agent). */
  const run = (argv: string[], agent: string | null = one) =>
    runRouteMigrationCli(agent === null ? argv : [...argv, "--agent", agent], {
      db: prisma,
      keyHex: KEY,
      stdout: (l) => out.push(l),
      stderr: (l) => errs.push(l),
    });
  const output = () => [...out, ...errs].join("\n");
  const resolved = async (agentId: string) =>
    Object.fromEntries(
      (await routes.listResolved(agentId))
        .filter((r) => !r.id.startsWith("platform:"))
        .map((r) => [r.name, r.credential]),
    );
  // `agent-env:KEY` is no longer accepted by the route service, so legacy rows
  // are seeded straight into the table, as they exist in a pre-removal DB.
  const mk = async (
    agentId: string,
    name: string,
    credentialSource: string,
    credentialValue?: string,
  ) => {
    if (credentialSource.startsWith("agent-env:")) {
      await prisma.agentCredentialRoute.create({
        data: {
          agentId,
          name,
          kind: "http",
          upstream: "https://api.example.test",
          sourceKind: "agent-env",
          sourceRef: credentialSource.slice("agent-env:".length),
          policy: POLICY,
        },
      });
      return;
    }
    await routes.create(agentId, {
      name,
      kind: "http",
      upstream: "https://api.example.test",
      credentialSource,
      ...(credentialValue ? { credentialValue } : {}),
      policy: POLICY,
    });
  };

  // The stored source of a route, read raw (the service no longer renders agent-env).
  const rawSource = async (agentId: string, name: string) => {
    const row = await prisma.agentCredentialRoute.findFirstOrThrow({
      where: { agentId, name },
    });
    return row.sourceRef
      ? `${row.sourceKind}:${row.sourceRef}`
      : row.sourceKind;
  };

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    crypto = makeSecretTokenCrypto({ key: KEY, env: {} });
    envs = new AgentEnvService(prisma, crypto);
    routes = new AgentCredentialRouteService(prisma, crypto, undefined, envs);
    out = [];
    errs = [];
    const accountId = await defaultAccountId(prisma);
    const agent = async (name: string) =>
      (await prisma.agent.create({ data: { accountId, name } })).id;
    one = await agent("Widget One");
    two = await agent("Widget Two");
    await envs.patch(one, { WIDGET_KEY: "tok-widget-one", OTHER: "kept" });
    await mk(one, "alpha", "agent-env:WIDGET_KEY");
    await mk(one, "beta", "agent-env:WIDGET_KEY");
    await mk(one, "plain", "literal", "tok-widget-lit");
    await envs.patch(two, { TWO_KEY: "tok-widget-two" });
    await mk(two, "gamma", "agent-env:TWO_KEY");
    await mk(two, "delta", "agent-env:UNSET_KEY");
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { id: { in: [one, two] } } });
    await prisma.$disconnect();
  });

  const expectNoValues = () => {
    for (const v of VALUES) expect(output()).not.toContain(v);
  };
  const envRow = (agentId: string, key: string) =>
    prisma.agentEnv.findUnique({ where: { agentId_key: { agentId, key } } });

  it("dry run reports the changes and writes nothing", async () => {
    expect(await run([])).toBe(0);
    expect(output()).toContain(`to switch: 2 route(s) for 1 agent(s): ${one}`);
    expect(await rawSource(one, "alpha")).toBe("agent-env:WIDGET_KEY");
    expect(await envs.getValue(one, "WIDGET_KEY")).toBe("tok-widget-one");
    expectNoValues();
  });

  it("apply copies, switches and verifies without clearing the env var", async () => {
    expect(await run(["--apply"])).toBe(0);
    const r = await resolved(one);
    expect(r.alpha).toEqual({ source: "literal", value: "tok-widget-one" });
    expect(r.beta).toEqual({ source: "literal", value: "tok-widget-one" });
    expect(r.plain.value).toBe("tok-widget-lit");
    expect(await envs.getValue(one, "WIDGET_KEY")).toBe("tok-widget-one");
    // Idempotent: nothing left to switch.
    out = [];
    expect(await run(["--apply"])).toBe(0);
    expect(output()).toContain("switched: 0 route(s)");
    expectNoValues();
  });

  it("clear removes the env var only when asked, and leaves other keys", async () => {
    expect(await run(["--clear"])).toBe(0);
    expect(output()).toContain("env vars to clear: 1");
    expect(await envs.getValue(one, "WIDGET_KEY")).toBe("tok-widget-one");
    expect(await run(["--apply", "--clear"])).toBe(0);
    expect(await envs.getValue(one, "WIDGET_KEY")).toBeNull();
    expect(await envs.getValue(one, "OTHER")).toBe("kept");
    expect((await resolved(one)).alpha.value).toBe("tok-widget-one");
    expectNoValues();
  });

  it("skips a route whose env var is unset, exits 1, and still migrates the others", async () => {
    expect(await run(["--apply", "--clear"], two)).toBe(1);
    expect(output()).toContain("skipped (no readable value): 1 route(s)");
    expect((await resolved(two)).gamma.value).toBe("tok-widget-two");
    expect(await rawSource(two, "delta")).toBe("agent-env:UNSET_KEY");
    // gamma was the only route on TWO_KEY, so --clear removed it.
    expect(await envs.getValue(two, "TWO_KEY")).toBeNull();
  });

  it("rollback restores the route source and the env var, also after a clear", async () => {
    await run(["--apply", "--clear"]);
    expect(await envs.getValue(one, "WIDGET_KEY")).toBeNull();

    out = [];
    expect(await run(["--rollback"])).toBe(0);
    expect(output()).toContain(`to restore: 2 route(s) for 1 agent(s): ${one}`);
    expect(await envs.getValue(one, "WIDGET_KEY")).toBeNull();

    expect(await run(["--rollback", "--apply"])).toBe(0);
    expect(await envs.getValue(one, "WIDGET_KEY")).toBe("tok-widget-one");
    // Restored as a masked secret, not a plain env var.
    const row = await envRow(one, "WIDGET_KEY");
    expect(row?.secret).toBe(true);
    expect(row?.enabled).toBe(true);
    const r = await resolved(one);
    expect(await rawSource(one, "alpha")).toBe("agent-env:WIDGET_KEY");
    expect(await rawSource(one, "beta")).toBe("agent-env:WIDGET_KEY");
    // The original literal route is untouched.
    expect(r.plain).toEqual({ source: "literal", value: "tok-widget-lit" });
    expectNoValues();
  });

  it("rollback without a prior clear re-sets a changed env var from the literal", async () => {
    await run(["--apply"]);
    await envs.patch(one, { WIDGET_KEY: "drifted" });
    expect(await run(["--rollback", "--apply"])).toBe(0);
    expect(await envs.getValue(one, "WIDGET_KEY")).toBe("tok-widget-one");
  });

  it("rollback over an existing non-secret env row marks it secret again", async () => {
    await run(["--apply"]);
    // An empty secretKeys set rewrites the row as a plain (non-secret) var.
    await envs.patch(one, { WIDGET_KEY: "x" }, new Set());
    expect((await envRow(one, "WIDGET_KEY"))?.secret).toBe(false);
    expect(await run(["--rollback", "--apply"])).toBe(0);
    expect(await envs.getValue(one, "WIDGET_KEY")).toBe("tok-widget-one");
    expect((await envRow(one, "WIDGET_KEY"))?.secret).toBe(true);
  });

  it("clear tombstones a template-sourced key so a template reconcile does not re-create it", async () => {
    await envs.patchFromTemplate(
      one,
      { TPL_KEY: "tok-widget-tpl" },
      new Set(["TPL_KEY"]),
    );
    await mk(one, "tpl", "agent-env:TPL_KEY");
    expect(await run(["--apply", "--clear"])).toBe(0);
    expect(output()).toContain("env vars cleared: 2");
    expect(await envs.getValue(one, "TPL_KEY")).toBeNull();
    const row = await envRow(one, "TPL_KEY");
    expect(row?.enabled).toBe(false);
    expect(row?.source).toBe("custom");
    expect(crypto.decrypt(row?.value as string)).toBe("");
    // The custom key is removed outright.
    expect(await envRow(one, "WIDGET_KEY")).toBeNull();

    await envs.patchFromTemplate(
      one,
      { TPL_KEY: "tok-widget-tpl" },
      new Set(["TPL_KEY"]),
    );
    expect(await envs.getValue(one, "TPL_KEY")).toBeNull();
    expect((await resolved(one)).tpl).toEqual({
      source: "literal",
      value: "tok-widget-tpl",
    });

    // Rollback still restores it.
    expect(await run(["--rollback", "--apply"])).toBe(0);
    expect(await envs.getValue(one, "TPL_KEY")).toBe("tok-widget-tpl");
    expect(await rawSource(one, "tpl")).toBe("agent-env:TPL_KEY");
    expectNoValues();
  });

  it("without --agent, each agent's route takes its own value for a shared key name", async () => {
    await envs.patch(one, { SHARED_KEY: "tok-shared-one" });
    await envs.patch(two, { SHARED_KEY: "tok-shared-two" });
    await mk(one, "shared", "agent-env:SHARED_KEY");
    await mk(two, "shared", "agent-env:SHARED_KEY");
    // Exit 1: agent two's UNSET_KEY route is skipped.
    expect(await run(["--apply"], null)).toBe(1);
    expect((await resolved(one)).shared).toEqual({
      source: "literal",
      value: "tok-shared-one",
    });
    expect((await resolved(two)).shared).toEqual({
      source: "literal",
      value: "tok-shared-two",
    });
    expect((await resolved(two)).gamma.value).toBe("tok-widget-two");
    expectNoValues();
  });

  it("skips an agent with an undecryptable literal and leaves its env var", async () => {
    expect(await run(["--apply"])).toBe(0);
    const alpha = await prisma.agentCredentialRoute.findFirstOrThrow({
      where: { agentId: one, name: "alpha" },
    });
    const otherCrypto = makeSecretTokenCrypto({ key: OTHER_KEY, env: {} });
    await prisma.agentCredentialRoute.update({
      where: { id: alpha.id },
      data: { literalEncrypted: otherCrypto.encrypt("tok-widget-one") },
    });
    out = [];
    expect(await run(["--apply", "--clear"])).toBe(1);
    expect(output()).toContain("undecryptable (skipped): 1 agent(s)");
    expect(output()).toContain("env vars cleared: 0");
    expect(await envs.getValue(one, "WIDGET_KEY")).toBe("tok-widget-one");
    expectNoValues();
  });

  it("rolls the agent back when the written literal does not verify", async () => {
    // Decrypts every ciphertext it did not write itself correctly, and
    // the ones it wrote to a different value, so the check after the
    // write fails.
    const written = new Set<string>();
    const lying: TokenCrypto = {
      encrypt: (v) => {
        const c = crypto.encrypt(v);
        written.add(c);
        return c;
      },
      decrypt: (c) => (written.has(c) ? "not-the-value" : crypto.decrypt(c)),
    };
    const report = await runRouteMigration(prisma, {
      crypto: lying,
      mode: "migrate",
      write: true,
      clear: true,
      agentId: one,
    });
    expect(written.size).toBeGreaterThan(0);
    expect(report.failedAgents).toEqual([one]);
    expect(report.routesWritten).toBe(0);
    expect(report.envsCleared).toBe(0);
    expect(await rawSource(one, "alpha")).toBe("agent-env:WIDGET_KEY");
    expect(await rawSource(one, "beta")).toBe("agent-env:WIDGET_KEY");
    expect(await envs.getValue(one, "WIDGET_KEY")).toBe("tok-widget-one");
  });

  it("converts an allowlisted agent-env route to platform:NAME, with dry run and rollback", async () => {
    await envs.patch(one, { SLACK_BOT_TOKEN: "xoxb-fixture-bot" });
    await mk(one, "slack", "agent-env:SLACK_BOT_TOKEN");
    const stored = () => rawSource(one, "slack");

    expect(await run([])).toBe(0);
    expect(await stored()).toBe("agent-env:SLACK_BOT_TOKEN");

    out = [];
    expect(await run(["--apply", "--clear"])).toBe(0);
    expect(await stored()).toBe("platform:slack-bot");
    // Resolved from the bundle until a record value exists; env var kept.
    expect((await resolved(one)).slack.value).toBe("xoxb-fixture-bot");
    expect(await envs.getValue(one, "SLACK_BOT_TOKEN")).toBe(
      "xoxb-fixture-bot",
    );
    expect(output()).not.toContain("xoxb-fixture-bot");

    out = [];
    expect(await run(["--rollback"])).toBe(0);
    expect(await stored()).toBe("platform:slack-bot");
    expect(await run(["--rollback", "--apply"])).toBe(0);
    expect(await stored()).toBe("agent-env:SLACK_BOT_TOKEN");

    // With the bundle value gone, a platform route is left alone.
    expect(await run(["--apply"])).toBe(0);
    expect(await stored()).toBe("platform:slack-bot");
    await prisma.agentEnv.deleteMany({
      where: { agentId: one, key: "SLACK_BOT_TOKEN" },
    });
    expect(await run(["--rollback", "--apply"])).toBe(0);
    expect(await stored()).toBe("platform:slack-bot");
  });
});
