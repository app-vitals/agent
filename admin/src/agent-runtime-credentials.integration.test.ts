/**
 * admin/src/agent-runtime-credentials.integration.test.ts
 * The runtime-only credential record against a real PostgreSQL DB with real
 * AES-256-GCM crypto: writes over the admin API (names only in every
 * response, encrypted at rest, unknown names 422) and the auth matrix of
 * GET /agents/{id}/runtime-credentials/resolved, and env writes of the Slack
 * names through /agents/{id}/envs kept in step with the record.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentService } from "./agents.ts";
import { createAdminApp, parseAdminApiKeys } from "./agents-api.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeSecretTokenCrypto, makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const ADMIN_KEY = "runtime-creds-admin-key";
const BOT = "xoxb-fake-gadget-bot-value";
const APP = "xapp-fake-gadget-app-value";

describeOrSkip("agent runtime credentials", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createAdminApp>;
  let service: AgentRuntimeCredentialService;
  let agentId: string;
  let otherAgentId: string;
  let runtimeKey: string;
  let toolsKey: string;
  let otherRuntimeKey: string;

  const call = (
    token: string | null,
    method: string,
    path: string,
    body?: unknown,
  ) =>
    app.request(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const tokens = new AgentTokenService(prisma);
    service = new AgentRuntimeCredentialService(prisma, makeTokenCrypto(KEY));
    const accountId = await defaultAccountId(prisma);
    agentId = (
      await prisma.agent.create({ data: { accountId, name: "Gadget A" } })
    ).id;
    otherAgentId = (
      await prisma.agent.create({ data: { accountId, name: "Gadget B" } })
    ).id;
    runtimeKey = (await tokens.create(agentId, "rt", "runtime")).rawToken;
    toolsKey = (await tokens.create(agentId, "tl", "tools")).rawToken;
    otherRuntimeKey = (await tokens.create(otherAgentId, "rt", "runtime"))
      .rawToken;
    app = createAdminApp({
      agentService: new AgentService(prisma),
      agentEnvService: new AgentEnvService(prisma, makeTokenCrypto(KEY)),
      agentTokenService: tokens,
      agentRuntimeCredentialService: service,
      sessionSecret: SESSION_SECRET,
      adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_KEY}:*`),
      agentMemberService: {
        exists: async () => false,
        listByEmail: async () => [],
      },
    } as never);
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({
      where: { id: { in: [agentId, otherAgentId] } },
    });
    await prisma.$disconnect();
  });

  const base = () => `/agents/${agentId}/runtime-credentials`;
  const put = (values: Record<string, string>, token = ADMIN_KEY) =>
    call(token, "PUT", base(), { values });

  it("encrypts at rest and returns names only on write and list", async () => {
    const res = await put({ SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
    expect(res.status).toBe(200);
    const written = await res.text();
    expect(written).not.toContain(BOT);
    expect(written).not.toContain(APP);
    expect(
      (
        JSON.parse(written) as { credentials: Array<{ name: string }> }
      ).credentials.map((c) => c.name),
    ).toEqual(["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"]);

    const rows = await prisma.agentRuntimeCredential.findMany({
      where: { agentId },
    });
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(BOT);
    expect(JSON.stringify(rows)).not.toContain(APP);

    for (const key of [ADMIN_KEY, toolsKey]) {
      const list = await call(key, "GET", base());
      expect(list.status).toBe(200);
      const text = await list.text();
      expect(text).not.toContain(BOT);
      expect(text).toContain("SLACK_BOT_TOKEN");
    }
  });

  it("upserts one name without touching the other", async () => {
    await put({ SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
    await put({ SLACK_BOT_TOKEN: "xoxb-rotated-gadget" });
    expect(await service.resolve(agentId)).toEqual({
      SLACK_APP_TOKEN: APP,
      SLACK_BOT_TOKEN: "xoxb-rotated-gadget",
    });
  });

  it("answers 422 for an unknown name or an empty value and writes nothing", async () => {
    const unknown = await put({ WIDGET_KEY: "sprocket-secret" });
    expect(unknown.status).toBe(422);
    expect(await unknown.text()).not.toContain("sprocket-secret");
    expect((await put({ SLACK_BOT_TOKEN: "" })).status).toBe(422);
    expect(
      await prisma.agentRuntimeCredential.count({ where: { agentId } }),
    ).toBe(0);
  });

  it("deletes by name; 404 when not stored", async () => {
    await put({ SLACK_BOT_TOKEN: BOT });
    expect(
      (await call(ADMIN_KEY, "DELETE", `${base()}/SLACK_BOT_TOKEN`)).status,
    ).toBe(204);
    expect(
      (await call(ADMIN_KEY, "DELETE", `${base()}/SLACK_BOT_TOKEN`)).status,
    ).toBe(404);
  });

  it("cascades away with the agent", async () => {
    await put({ SLACK_BOT_TOKEN: BOT });
    await prisma.agent.delete({ where: { id: agentId } });
    expect(
      await prisma.agentRuntimeCredential.count({ where: { agentId } }),
    ).toBe(0);
  });

  describe("resolved", () => {
    it("returns decrypted values to the agent's runtime token", async () => {
      await put({ SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
      const res = await call(runtimeKey, "GET", `${base()}/resolved`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        credentials: { SLACK_APP_TOKEN: APP, SLACK_BOT_TOKEN: BOT },
      });
    });

    it("is an empty map when nothing is stored", async () => {
      const res = await call(runtimeKey, "GET", `${base()}/resolved`);
      expect(await res.json()).toEqual({ credentials: {} });
    });

    it("is 403 for tools tokens, other agents' tokens and admin keys, 401 anonymous", async () => {
      await put({ SLACK_BOT_TOKEN: BOT });
      for (const key of [toolsKey, otherRuntimeKey, ADMIN_KEY]) {
        const res = await call(key, "GET", `${base()}/resolved`);
        expect(res.status).toBe(403);
        expect(await res.text()).not.toContain(BOT);
      }
      expect((await call(null, "GET", `${base()}/resolved`)).status).toBe(401);
    });

    it("tools and runtime tokens cannot write", async () => {
      for (const key of [toolsKey, runtimeKey]) {
        expect((await put({ SLACK_BOT_TOKEN: "xoxb-x" }, key)).status).toBe(
          403,
        );
        expect(
          (await call(key, "DELETE", `${base()}/SLACK_BOT_TOKEN`)).status,
        ).toBe(403);
      }
    });

    it("a row that cannot be decrypted is a generic 500 with no value", async () => {
      await put({ SLACK_BOT_TOKEN: BOT });
      // A different key: the stored ciphertext no longer decrypts.
      const strict = new AgentRuntimeCredentialService(
        prisma,
        makeSecretTokenCrypto({
          key: "0000000000000000000000000000000000000000000000000000000000000002",
          env: {},
        }),
      );
      await expect(strict.resolve(agentId)).rejects.toThrow(
        "failed to decrypt runtime credentials",
      );
    });
  });

  describe("env writes of the record names", () => {
    const envs = () => `/agents/${agentId}/envs`;

    it("PATCH rotates the record value, so the record does not shadow it", async () => {
      await put({ SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
      const res = await call(ADMIN_KEY, "PATCH", envs(), {
        env: { SLACK_BOT_TOKEN: "xoxb-rotated-gadget", WIDGET_MODE: "on" },
      });
      expect(res.status).toBe(200);
      expect(await service.resolve(agentId)).toEqual({
        SLACK_APP_TOKEN: APP,
        SLACK_BOT_TOKEN: "xoxb-rotated-gadget",
      });
    });

    it("DELETE of an env key also deletes the record row (disconnect)", async () => {
      await put({ SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
      await call(ADMIN_KEY, "PATCH", envs(), {
        env: { SLACK_APP_TOKEN: APP },
      });
      expect(
        (await call(ADMIN_KEY, "DELETE", `${envs()}/SLACK_APP_TOKEN`)).status,
      ).toBe(204);
      expect(await service.names(agentId)).toEqual(["SLACK_BOT_TOKEN"]);
    });

    it("POST replace sets names in the body and drops omitted ones", async () => {
      await put({ SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
      const res = await call(ADMIN_KEY, "POST", envs(), {
        SLACK_APP_TOKEN: "xapp-replaced-gadget",
        WIDGET_MODE: "on",
      });
      expect(res.status).toBe(201);
      expect(await service.resolve(agentId)).toEqual({
        SLACK_APP_TOKEN: "xapp-replaced-gadget",
      });
    });

    describe("GitHub PAT", () => {
      const PAT = "ghp-fake-record-gadget";
      const ENV_PAT = "ghp-fake-env-gadget";
      const envKeys = async () =>
        Object.keys(
          (
            await new AgentEnvService(
              prisma,
              makeTokenCrypto(KEY),
            ).getByAgentId(agentId)
          )?.env ?? {},
        ).sort();

      it("POST replace keeps a record PAT the env did not hold", async () => {
        await put({ GH_TOKEN: PAT });
        const res = await call(ADMIN_KEY, "POST", envs(), {
          WIDGET_MODE: "on",
        });
        expect(res.status).toBe(201);
        expect(await service.resolve(agentId)).toEqual({ GH_TOKEN: PAT });
      });

      it("POST replace that drops an env copy removes both", async () => {
        await call(ADMIN_KEY, "PATCH", envs(), { env: { GH_TOKEN: ENV_PAT } });
        expect(await service.resolve(agentId)).toEqual({ GH_TOKEN: ENV_PAT });
        const res = await call(ADMIN_KEY, "POST", envs(), {
          WIDGET_MODE: "on",
        });
        expect(res.status).toBe(201);
        expect(await service.names(agentId)).toEqual([]);
        expect(await envKeys()).toEqual(["WIDGET_MODE"]);
      });

      it("POST replace with a PAT sets both", async () => {
        await put({ GH_TOKEN: PAT });
        await call(ADMIN_KEY, "POST", envs(), { GH_TOKEN: ENV_PAT });
        expect(await service.resolve(agentId)).toEqual({ GH_TOKEN: ENV_PAT });
        expect(await envKeys()).toEqual(["GH_TOKEN"]);
      });

      it("DELETE of an env copy removes both", async () => {
        await call(ADMIN_KEY, "PATCH", envs(), { env: { GH_TOKEN: ENV_PAT } });
        expect(
          (await call(ADMIN_KEY, "DELETE", `${envs()}/GH_TOKEN`)).status,
        ).toBe(204);
        expect(await service.names(agentId)).toEqual([]);
        expect(await envKeys()).toEqual([]);
      });

      it("the record delete route removes a record-only PAT", async () => {
        await put({ GH_TOKEN: PAT });
        expect(
          (await call(ADMIN_KEY, "DELETE", `${base()}/GH_TOKEN`)).status,
        ).toBe(204);
        expect(await service.names(agentId)).toEqual([]);
      });
    });
  });
});
