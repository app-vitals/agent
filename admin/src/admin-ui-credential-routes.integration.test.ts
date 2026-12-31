/**
 * admin/src/admin-ui-credential-routes.integration.test.ts
 * The Credential routes card against a real PostgreSQL DB: the agent page
 * lists the generated and custom routes with credential availability and no
 * secret value, offers no group switch, and creates, edits and deletes custom
 * routes through the admin form routes.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { makeMockDeps, makeSessionCookie } from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { storeLiteralRoute } from "./credential-routes.fixtures.ts";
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
    await storeLiteralRoute(prisma, crypto, agentId, {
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
    const res = await get(`/admin/agents/${agentId}/connections`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain(ENV_SECRET);
    expect(html).not.toContain(LITERAL_SECRET);
    return html.slice(html.indexOf('id="credential-routes-card"'));
  };

  it("lists the custom route and the generated platform routes without any switch", async () => {
    const html = await card();
    expect(html).toContain("widgets-api");
    expect(html).toContain("custom");
    expect(html).toContain("generated");
    expect(html).toContain(URLS.taskStoreUrl);
    expect(html).toContain("platform:task-store");
  });

  const post = (path: string, fields: Record<string, string>) =>
    app.request(path, {
      method: "POST",
      body: new URLSearchParams(fields).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: `admin_session=${cookie}`,
      },
    });
  const base = () => `/admin/agents/${agentId}/credential-routes`;
  const fields = (over: Record<string, string>) => ({
    name: "gadgets-api",
    kind: "http",
    upstream: "https://gadgets.example.com",
    methods: "GET",
    paths: "/**",
    ...over,
  });

  it("refuses a new literal route, stores nothing and never renders it", async () => {
    const secret = "created-secret-value-3";
    const res = await post(base(), fields({ credentialValue: secret }));
    expect(res.status).toBe(302);
    const loc = res.headers.get("location") ?? "";
    expect(loc).toContain("routeError=");
    expect(decodeURIComponent(loc)).not.toContain(secret);
    expect(
      await prisma.agentCredentialRoute.count({
        where: { agentId, name: "gadgets-api" },
      }),
    ).toBe(0);
    const html = await (
      await get(`/admin/agents/${agentId}/connections`)
    ).text();
    expect(html).not.toContain(secret);
  });

  it("answers a validation error inline", async () => {
    const res = await post(base(), fields({ upstream: "not a url" }));
    expect(res.status).toBe(302);
    const loc = res.headers.get("location") ?? "";
    expect(loc).toContain("routeError=");
    const html = await (
      await get(
        `/admin/agents/${agentId}/connections${loc.slice(loc.indexOf("?"))}`,
      )
    ).text();
    expect(html).toContain('id="credential-routes-error"');
  });

  it("edits a route and keeps the stored secret when no value is sent", async () => {
    const before = await prisma.agentCredentialRoute.findFirstOrThrow({
      where: { agentId, name: "widgets-api" },
    });
    const res = await post(
      `${base()}/${before.id}/update`,
      fields({ name: "widgets-api", upstream: "https://widgets2.example.com" }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).not.toContain("routeError");
    const after = await prisma.agentCredentialRoute.findFirstOrThrow({
      where: { id: before.id },
    });
    expect(after.upstream).toContain("widgets2.example.com");
    expect(after.literalEncrypted).toBe(before.literalEncrypted);
  });

  it("keeps stored policy.rules when the edit form is submitted", async () => {
    const rules = [{ method: "POST", path: "/v1/graphql" }];
    const created = await storeLiteralRoute(
      prisma,
      makeTokenCrypto(KEY),
      agentId,
      {
        name: "ruled-api",
        kind: "http",
        upstream: "https://ruled.example.com",
        credentialSource: "literal",
        credentialValue: "ruled-secret-5",
        policy: { methods: ["GET"], paths: ["/v1/**"], rules },
      },
    );
    const res = await post(
      `${base()}/${created.id}/update`,
      fields({
        name: "ruled-api",
        upstream: "https://ruled2.example.com",
        methods: "GET,PUT",
        paths: "/v2/**",
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).not.toContain("routeError");
    const after = (await service.list(agentId)).find(
      (r) => r.id === created.id,
    );
    expect(after?.upstream).toContain("ruled2.example.com");
    expect(after?.policy.methods).toEqual(["GET", "PUT"]);
    expect(after?.policy.paths).toEqual(["/v2/**"]);
    expect(after?.policy.rules).toEqual(rules);
  });

  it("edits an npm route from the form, keeping its token", async () => {
    const created = await storeLiteralRoute(
      prisma,
      makeTokenCrypto(KEY),
      agentId,
      {
        name: "packages",
        kind: "npm",
        upstream: "https://registry.example.com",
        credentialSource: "literal",
        credentialValue: "npm-secret-value-6",
        scopes: ["@example-scope"],
        policy: { methods: ["GET"], paths: ["/**"] },
      },
    );
    const res = await post(
      `${base()}/${created.id}/update`,
      fields({
        name: "packages",
        kind: "npm",
        upstream: "https://other.example.com",
        scopes: "@example-scope @other-scope",
        publicUpstream: "",
        credentialValue: "",
      }),
    );
    expect(res.headers.get("location")).not.toContain("routeError=");
    const after = await prisma.agentCredentialRoute.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect([after.kind, after.upstream, after.scopes]).toEqual([
      "npm",
      "https://other.example.com/",
      ["@example-scope", "@other-scope"],
    ]);
    expect(after.literalEncrypted).not.toBeNull();
  });

  it("refuses a rotation and keeps the stored secret", async () => {
    const before = await prisma.agentCredentialRoute.findFirstOrThrow({
      where: { agentId, name: "widgets-api" },
    });
    const res = await post(
      `${base()}/${before.id}/update`,
      fields({ name: "widgets-api", credentialValue: "rotated-secret-4" }),
    );
    expect(res.headers.get("location")).toContain("routeError=");
    const after = await prisma.agentCredentialRoute.findFirstOrThrow({
      where: { id: before.id },
    });
    expect(after.literalEncrypted).toBe(before.literalEncrypted);
  });

  it("deletes a custom route", async () => {
    const row = await prisma.agentCredentialRoute.findFirstOrThrow({
      where: { agentId, name: "widgets-api" },
    });
    const res = await post(`${base()}/${row.id}/delete`, {});
    expect(res.status).toBe(302);
    expect(
      await prisma.agentCredentialRoute.count({ where: { id: row.id } }),
    ).toBe(0);
  });

  it("does not edit or delete a platform-managed route", async () => {
    for (const op of ["update", "delete"]) {
      const res = await post(
        `${base()}/platform:task-store/${op}`,
        fields({ name: "task-store" }),
      );
      expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain(
        "not found",
      );
    }
  });
});
