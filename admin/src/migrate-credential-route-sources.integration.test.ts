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
import { runRouteMigrationCli } from "./migrate-credential-route-sources.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeSecretTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const VALUES = ["tok-widget-one", "tok-widget-two", "tok-widget-lit"];
const POLICY = { methods: ["GET"], paths: ["/**"] };

describeOrSkip("migrate-credential-route-sources", () => {
  let prisma: PrismaClient;
  let envs: AgentEnvService;
  let routes: AgentCredentialRouteService;
  let one: string;
  let two: string;
  let out: string[];
  let errs: string[];

  const run = (argv: string[], agent = one) =>
    runRouteMigrationCli([...argv, "--agent", agent], {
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
  const mk = (
    agentId: string,
    name: string,
    credentialSource: string,
    credentialValue?: string,
  ) =>
    routes.create(agentId, {
      name,
      kind: "http",
      upstream: "https://api.example.test",
      credentialSource,
      ...(credentialValue ? { credentialValue } : {}),
      policy: POLICY,
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const crypto = makeSecretTokenCrypto({ key: KEY, env: {} });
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

  it("dry run reports the changes and writes nothing", async () => {
    expect(await run([])).toBe(0);
    expect(output()).toContain(`to switch: 2 route(s) for 1 agent(s): ${one}`);
    expect((await resolved(one)).alpha.source).toBe("agent-env:WIDGET_KEY");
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
    expect((await resolved(two)).delta.source).toBe("agent-env:UNSET_KEY");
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
    const r = await resolved(one);
    expect(r.alpha).toEqual({
      source: "agent-env:WIDGET_KEY",
      value: "tok-widget-one",
    });
    expect(r.beta.source).toBe("agent-env:WIDGET_KEY");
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
});
