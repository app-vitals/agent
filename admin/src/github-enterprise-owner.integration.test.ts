/**
 * admin/src/github-enterprise-owner.integration.test.ts
 * Owner-managed GitHub Enterprise apps against a real PostgreSQL DB: per
 * account scoping, the owner's default account, exclusion of other accounts'
 * apps, and audit attribution of owner mutations to the session actor.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import { makeSessionCookie } from "./admin-ui.fixtures.ts";
import { AgentService } from "./agents.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import type { CallerScope } from "./caller-scope.ts";
import { createGithubEnterpriseApp } from "./github-enterprise-api.ts";
import { GitHubEnterpriseAppService } from "./github-enterprise-apps.ts";
import {
  PrismaInstallationAgents,
  PrismaInstallationAudit,
} from "./installation-ports.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SECRET = "test-secret-32chars-for-ghe-api!!";
const { privateKey: PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const PEM_BODY = PEM.split("\n")[1] as string;

describeOrSkip("owner-managed GitHub Enterprise apps (integration)", () => {
  let prisma: PrismaClient;
  let appService: GitHubEnterpriseAppService;
  let a: string;
  let b: string;
  let root: Hono;

  const scopes = (): Record<string, CallerScope> => ({
    "owner-a@example.com": {
      kind: "scoped",
      accountId: a,
      agentIds: [],
      role: "owner",
    },
    "member-a@example.com": {
      kind: "scoped",
      accountId: a,
      agentIds: [],
      role: "member",
    },
  });

  const as = async (email: string) => ({
    cookie: `admin_session=${await makeSessionCookie(SECRET, `id-${email}`, email, false)}`,
  });
  const body = {
    appId: "12345",
    slug: "example-installer",
    enterpriseSlug: "acme",
    privateKey: PEM,
  };
  const put = async (path: string, email: string) =>
    root.request(path, {
      method: "PUT",
      headers: { ...(await as(email)), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.adminAuditEvent.deleteMany();
    await prisma.gitHubReconcileAudit.deleteMany();
    await prisma.gitHubEnterpriseApp.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
    a = (await prisma.account.create({ data: { name: "Alpha" } })).id;
    b = (await prisma.account.create({ data: { name: "Beta" } })).id;
    appService = new GitHubEnterpriseAppService(
      prisma,
      makeStrictTokenCrypto("c".repeat(64)),
    );
    const api = createGithubEnterpriseApp({
      appService,
      agentService: { getSummary: async () => null } as never,
      agentGitHubAppService: { list: async () => [] } as never,
      sessionSecret: SECRET,
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
      agentTokenService: { validate: async () => null } as never,
      callerScopeResolver: async (email) =>
        scopes()[email] ?? { kind: "scoped", accountId: null, agentIds: [] },
      isAdminSession: () => false,
    });
    root = new Hono();
    root.use("*", auditContextMiddleware({ env: {} }));
    root.use(
      "*",
      auditMiddleware({
        recorder: new AuditRecorder({
          prisma,
          log: () => {},
          logError: () => {},
        }),
        actions: AUDIT_ACTIONS,
      }),
    );
    root.route("/", api as never);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("an owner saves under their own account and cannot touch another account's row", async () => {
    await appService.save({
      accountId: b,
      role: "installer",
      appId: "777",
      slug: "other-installer",
      enterpriseSlug: "acme",
      privateKey: PEM,
    });
    const res = await put(
      `/github-enterprise/apps/installer?accountId=${a}`,
      "owner-a@example.com",
    );
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(PEM_BODY);
    expect((await appService.get("installer", a))?.appId).toBe("12345");

    const denied = await put(
      `/github-enterprise/apps/installer?accountId=${b}`,
      "owner-a@example.com",
    );
    expect(denied.status).toBe(403);
    const del = await root.request(
      `/github-enterprise/apps/installer?accountId=${b}`,
      { method: "DELETE", headers: await as("owner-a@example.com") },
    );
    expect(del.status).toBe(403);
    expect((await appService.get("installer", b))?.appId).toBe("777");
  });

  it("an owner defaults to their own account and never sees other accounts' apps", async () => {
    await appService.save({
      accountId: b,
      role: "lookup",
      appId: "777",
      slug: "other-lookup",
      privateKey: PEM,
    });
    const headers = await as("owner-a@example.com");
    const empty = (await (
      await root.request("/github-enterprise/apps", { headers })
    ).json()) as { configured: boolean };
    expect(empty.configured).toBe(false);

    expect(
      (await put("/github-enterprise/apps/lookup", "owner-a@example.com"))
        .status,
    ).toBe(200);
    const status = (await (
      await root.request("/github-enterprise/apps", { headers })
    ).json()) as { lookup: { slug: string } | null };
    expect(status.lookup?.slug).toBe("example-installer");
    expect((await appService.get("lookup", b))?.slug).toBe("other-lookup");
    expect(
      await prisma.gitHubEnterpriseApp.count({ where: { accountId: a } }),
    ).toBe(1);
  });

  it("an owner cannot reach the deployment-wide (no account) app", async () => {
    const headers = await as("owner-a@example.com");
    for (const q of ["?accountId=", "?accountId=none"]) {
      const res = await put(
        `/github-enterprise/apps/installer${q}`,
        "owner-a@example.com",
      );
      expect([400, 403]).toContain(res.status);
      const del = await root.request(`/github-enterprise/apps/installer${q}`, {
        method: "DELETE",
        headers,
      });
      expect([400, 403]).toContain(del.status);
    }
    expect(await prisma.gitHubEnterpriseApp.count()).toBe(0);
  });

  it("an owner cannot install, uninstall or list orgs for another account's agent", async () => {
    await appService.save({
      accountId: a,
      role: "installer",
      appId: "12345",
      slug: "example-installer",
      enterpriseSlug: "acme",
      privateKey: PEM,
    });
    const other = await prisma.agent.create({
      data: { accountId: b, name: "Other Agent", repos: ["acme-eng/x"] },
    });
    const githubCalls: string[] = [];
    const api = createGithubEnterpriseApp({
      appService,
      agentService: new AgentService(prisma),
      agentGitHubAppService: {
        list: async () => [
          { id: "row-1", appId: "777", slug: "target-app", clientId: null },
        ],
      } as never,
      sessionSecret: SECRET,
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
      agentTokenService: { validate: async () => null } as never,
      callerScopeResolver: async (email) =>
        scopes()[email] ?? { kind: "scoped", accountId: null, agentIds: [] },
      isAdminSession: () => false,
      uninstall: {
        agents: new PrismaInstallationAgents(prisma),
        audit: new PrismaInstallationAudit(prisma),
      },
      fetchFn: (async (input: RequestInfo | URL) => {
        githubCalls.push(String(input));
        throw new Error("no GitHub call expected");
      }) as unknown as typeof fetch,
    });
    const headers = await as("owner-a@example.com");
    const orgs = await api.request(
      `/github-enterprise/orgs?accountId=${a}&agentId=${other.id}`,
      { headers },
    );
    expect(orgs.status).toBe(404);
    expect(await orgs.text()).not.toContain("target-app");
    const install = await api.request(
      `/github-enterprise/orgs/acme-eng/install?accountId=${a}`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId: other.id,
          repositorySelection: "all",
        }),
      },
    );
    expect(install.status).toBe(404);
    const del = await api.request(
      `/github-enterprise/orgs/acme-eng/install?accountId=${a}&agentId=${other.id}`,
      { method: "DELETE", headers },
    );
    expect(del.status).toBe(404);
    expect(githubCalls).toEqual([]);
    expect(await prisma.gitHubReconcileAudit.count()).toBe(0);
    expect(
      (await prisma.agent.findUnique({ where: { id: other.id } }))?.repos,
    ).toEqual(["acme-eng/x"]);
  });

  it("a member is refused and nothing is stored", async () => {
    const res = await put(
      `/github-enterprise/apps/installer?accountId=${a}`,
      "member-a@example.com",
    );
    expect(res.status).toBe(403);
    expect(await prisma.gitHubEnterpriseApp.count()).toBe(0);
  });

  it("owner mutations are audited as the owner's session actor", async () => {
    await put(
      `/github-enterprise/apps/installer?accountId=${a}`,
      "owner-a@example.com",
    );
    await root.request(`/github-enterprise/apps/installer?accountId=${a}`, {
      method: "DELETE",
      headers: await as("owner-a@example.com"),
    });
    const events = await prisma.adminAuditEvent.findMany({
      orderBy: { createdAt: "asc" },
    });
    const actions = events.map((e) => e.action);
    expect(actions).toContain("github-enterprise.app.set");
    expect(actions).toContain("github-enterprise.app.remove");
    for (const e of events) {
      expect(e.actorKind).toBe("session");
      expect(e.actorEmail).toBe("owner-a@example.com");
      expect(e.actorScope).toBe("session");
      expect(JSON.stringify(e.detail)).not.toContain(PEM_BODY);
    }
  });
});
