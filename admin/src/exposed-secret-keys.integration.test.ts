/**
 * admin/src/exposed-secret-keys.integration.test.ts
 * GET /agents/:id/envs reports the names of the exposed secrets in the agent's
 * config bundle to a key scoped to that agent: the names only, matching what
 * GET /agents/:id/config adds. Real Postgres, all values made up.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import {
  createSecretDeliveryHarness,
  type HarnessCaller,
  type SecretDeliveryHarness,
} from "./test-support/secret-delivery-harness.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const VALUE = "made-up-exposed-value-7a21";
const BROKERED = "made-up-brokered-value-c093";
const PLAIN = "made-up-env-value-55de";

describeOrSkip("exposed secret names on the env read (integration)", () => {
  let prisma: PrismaClient;
  let h: SecretDeliveryHarness;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    h = await createSecretDeliveryHarness(prisma);
  });

  afterEach(async () => {
    await h.cleanup();
    await prisma.$disconnect();
  });

  async function expose(name: string, value = VALUE) {
    await h.store.setAgentSecret(h.agentId, name, {
      value,
      delivery: "exposed",
    });
  }

  async function readEnvs(caller: HarnessCaller, app = h.app) {
    const res = await h.request(
      caller,
      "GET",
      `/agents/${h.agentId}/envs`,
      undefined,
      app,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    for (const value of [VALUE, BROKERED]) expect(text).not.toContain(value);
    return JSON.parse(text) as {
      env: Record<string, string>;
      secretKeys: string[];
      exposedSecretKeys?: string[];
    };
  }

  async function bundleEnv(app = h.app) {
    const res = await h.request(
      "runtime",
      "GET",
      `/agents/${h.agentId}/config`,
      undefined,
      app,
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { env: Record<string, string> }).env;
  }

  it("lists the exposed secrets to the agent's own keys, names only", async () => {
    await h.envs.patch(h.agentId, { LOG_STYLE: PLAIN });
    await expose("WIDGET_TOKEN");
    const shared = await h.store.createAccountSecret(h.accountId, {
      name: "GADGET_TOKEN",
      value: VALUE,
    });
    await h.store.attachAccountSecret(h.accountId, shared.id, {
      agentId: h.agentId,
      delivery: "exposed",
    });

    for (const caller of ["tools", "envKey"] as const) {
      const body = await readEnvs(caller);
      expect(body.exposedSecretKeys).toEqual(["GADGET_TOKEN", "WIDGET_TOKEN"]);
      expect(body.env).toEqual({ LOG_STYLE: PLAIN });
      expect(body.secretKeys).toEqual([]);
    }
  });

  it("is an empty list when nothing is exposed", async () => {
    expect((await readEnvs("tools")).exposedSecretKeys).toEqual([]);
  });

  it("leaves out brokered, overridden and record-only names", async () => {
    await expose("WIDGET_TOKEN");
    await expose("OVERRIDDEN_TOKEN");
    await expose("GH_TOKEN");
    await h.store.setAgentSecret(h.agentId, "BROKERED_TOKEN", {
      value: BROKERED,
      delivery: "broker",
    });
    await h.envs.patch(h.agentId, { OVERRIDDEN_TOKEN: PLAIN });

    const body = await readEnvs("tools");
    expect(body.exposedSecretKeys).toEqual(["WIDGET_TOKEN"]);
    const bundle = await bundleEnv();
    expect(bundle.WIDGET_TOKEN).toBe(VALUE);
    expect(bundle.OVERRIDDEN_TOKEN).toBe(PLAIN);
    expect(bundle).not.toHaveProperty("BROKERED_TOKEN");
    expect(bundle).not.toHaveProperty("GH_TOKEN");
  });

  it("leaves out a model credential the chosen sign-in does not deliver", async () => {
    await expose("WIDGET_TOKEN");
    await expose("ANTHROPIC_API_KEY");
    await expose("CLAUDE_CODE_OAUTH_TOKEN");
    await prisma.agent.update({
      where: { id: h.agentId },
      data: { modelSignIn: "claude_api_key" },
    });

    expect((await readEnvs("tools")).exposedSecretKeys).toEqual([
      "ANTHROPIC_API_KEY",
      "WIDGET_TOKEN",
    ]);
    expect(await bundleEnv()).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("leaves out a name the chosen sign-in fills from another secret", async () => {
    await expose("ANTHROPIC_API_KEY");
    await h.store.setAgentSecret(h.agentId, "TEAM_MODEL_KEY", {
      value: BROKERED,
      delivery: "broker",
    });
    await prisma.agent.update({
      where: { id: h.agentId },
      data: {
        modelSignIn: "claude_api_key",
        modelSignInSecret: "TEAM_MODEL_KEY",
      },
    });

    expect((await readEnvs("tools")).exposedSecretKeys).toEqual([]);
    expect((await bundleEnv()).ANTHROPIC_API_KEY).toBe(BROKERED);
  });

  it("leaves out Anthropic credentials stripped under federation", async () => {
    await expose("WIDGET_TOKEN");
    await expose("ANTHROPIC_API_KEY");
    const app = h.appWith({ anthropicFederationEnabled: true });

    expect((await readEnvs("tools", app)).exposedSecretKeys).toEqual([
      "WIDGET_TOKEN",
    ]);
    expect(await bundleEnv(app)).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("omits the field for admins and sessions", async () => {
    await expose("WIDGET_TOKEN");
    for (const caller of ["admin", "owner", "member"] as const) {
      expect(await readEnvs(caller)).not.toHaveProperty("exposedSecretKeys");
    }
  });

  it("refuses another agent's key", async () => {
    await expose("WIDGET_TOKEN");
    const other = await prisma.agent.create({
      data: {
        accountId: h.accountId,
        name: "Other Agent",
        specialty: "specialist",
      },
    });
    const tokens = new AgentTokenService(prisma);
    for (const kind of ["tools", "runtime"] as const) {
      const { rawToken } = await tokens.create(other.id, kind, kind);
      const res = await h.app.request(`/agents/${h.agentId}/envs`, {
        headers: { Authorization: `Bearer ${rawToken}` },
      });
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain("WIDGET_TOKEN");
    }
  });
});
