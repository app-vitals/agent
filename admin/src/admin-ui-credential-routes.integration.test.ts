/**
 * admin/src/admin-ui-credential-routes.integration.test.ts
 * The Credential routes card and its temporary group switch against a real
 * PostgreSQL DB: the agent page lists the generated and custom routes with
 * credential availability and no secret value, and the form post switches the
 * `api` group on and off through AgentCredentialRouteService.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { makeMockDeps, makeSessionCookie } from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const URLS = {
  taskStoreUrl: "http://task-store.example.svc:4000",
  adminUrl: "http://admin.example.svc:3001",
  chatUrl: "http://chat.example.svc:3000",
};
const ENV_SECRET = "env-secret-value-1";
const LITERAL_SECRET = "literal-secret-value-2";

describeOrSkip("Credential routes card (real DB)", () => {
  let prisma: PrismaClient;
  let service: AgentCredentialRouteService;
  let agentId: string;
  let app: ReturnType<typeof createAdminUIApp>;
  let cookie: string;

  const get = (path: string) =>
    app.request(path, { headers: { Cookie: `admin_session=${cookie}` } });
  const post = (enabled: string, group = "api") =>
    app.request(`/admin/agents/${agentId}/credential-route-groups/${group}`, {
      method: "POST",
      body: new URLSearchParams({ enabled }).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: `admin_session=${cookie}`,
      },
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const crypto = makeTokenCrypto(KEY);
    const envs = new AgentEnvService(prisma, crypto);
    const accountId = await defaultAccountId(prisma);
    agentId = (
      await prisma.agent.create({ data: { name: "Card Agent", accountId } })
    ).id;
    await envs.upsert(agentId, { SHIPWRIGHT_TASK_STORE_TOKEN: ENV_SECRET });
    service = new AgentCredentialRouteService(prisma, crypto, undefined, envs, {
      urls: URLS,
    });
    await service.create(agentId, {
      name: "widgets-api",
      kind: "http",
      upstream: "https://widgets.example.com",
      credentialSource: "literal",
      credentialValue: LITERAL_SECRET,
      policy: { methods: ["GET"], paths: ["/v1/**"] },
    });
    const base = makeMockDeps();
    app = createAdminUIApp(
      makeMockDeps({
        agentService: {
          ...base.agentService,
          getDetail: async (id: string) => {
            const detail = await base.agentService.getDetail(id);
            return detail && { ...detail, id: agentId, accountId };
          },
        },
        agentEnvService: envs,
        agentCredentialRouteService: service,
      }),
    );
    cookie = await makeSessionCookie();
  });

  afterEach(async () => {
    await prisma.agent.delete({ where: { id: agentId } });
    await prisma.$disconnect();
  });

  const card = async () => {
    const res = await get(`/admin/agents/${agentId}/configuration`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain(ENV_SECRET);
    expect(html).not.toContain(LITERAL_SECRET);
    return html.slice(html.indexOf('id="credential-routes-card"'));
  };

  it("lists only the custom route while the group is off", async () => {
    const html = await card();
    expect(html).toContain("widgets-api");
    expect(html).toContain("custom");
    expect(html).not.toContain("task-store");
  });

  it("switches the group on and off through the form post", async () => {
    const on = await post("true");
    expect(on.status).toBe(302);
    expect(await service.listPlatformGroups(agentId)).toEqual(["api"]);
    const html = await card();
    expect(html).toContain("generated");
    expect(html).toContain(URLS.taskStoreUrl);
    expect(html).toContain("agent-env:SHIPWRIGHT_TASK_STORE_TOKEN");

    const off = await post("false");
    expect(off.status).toBe(302);
    expect(await service.listPlatformGroups(agentId)).toEqual([]);
    expect(await card()).not.toContain("generated");
  });
});
