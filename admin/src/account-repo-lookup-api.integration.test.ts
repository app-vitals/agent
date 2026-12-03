/**
 * admin/src/account-repo-lookup-api.integration.test.ts
 * POST /account-lookup/by-repos against real Postgres (MA-2.5).
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountRepoLookupService } from "./account-repo-lookup.ts";
import { createAccountRepoLookupApp } from "./account-repo-lookup-api.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("/account-lookup/by-repos API (integration)", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createAccountRepoLookupApp>;
  const headers = {
    Authorization: "Bearer k",
    "Content-Type": "application/json",
  };

  const lookup = async (repos: string[]) => {
    const res = await app.request("/account-lookup/by-repos", {
      method: "POST",
      headers,
      body: JSON.stringify({ repos }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      repos: { repo: string; accountIds: string[] }[];
      singleAccount: boolean;
      singleAccountId: string | null;
    };
  };

  const account = (name: string) =>
    prisma.account.create({ data: { name } }).then((a) => a.id);

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentMember.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.account.deleteMany();
    app = createAccountRepoLookupApp({
      lookup: new AccountRepoLookupService(prisma),
      sessionSecret: "s".repeat(32),
      adminApiKeys: new Map([
        ["k", { name: "t", scope: "*" }],
        ["scoped", { name: "s", scope: "agent-1" }],
      ]),
      agentTokenService: { validate: async () => null } as never,
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("returns zero, one and several accounts per repo", async () => {
    const a = await account("A");
    const b = await account("B");
    await prisma.agent.create({
      data: { name: "x", accountId: a, repos: ["acme/widgets", "acme/one"] },
    });
    await prisma.agent.create({
      data: { name: "y", accountId: b, repos: ["acme/widgets"] },
    });
    await prisma.agent.create({
      data: { name: "z", accountId: a, repos: ["acme/widgets"] },
    });

    const body = await lookup(["acme/widgets", "acme/one", "acme/none"]);
    expect(body.repos).toEqual([
      { repo: "acme/widgets", accountIds: [a, b].sort() },
      { repo: "acme/one", accountIds: [a] },
      { repo: "acme/none", accountIds: [] },
    ]);
    expect(body.singleAccount).toBe(false);
    expect(body.singleAccountId).toBeNull();
  });

  it("ignores deleted agents", async () => {
    const a = await account("A");
    const b = await account("B");
    await prisma.agent.create({
      data: { name: "x", accountId: a, repos: ["acme/widgets"] },
    });
    const gone = await prisma.agent.create({
      data: { name: "y", accountId: b, repos: ["acme/widgets"] },
    });
    await prisma.agent.delete({ where: { id: gone.id } });

    const body = await lookup(["acme/widgets"]);
    expect(body.repos).toEqual([{ repo: "acme/widgets", accountIds: [a] }]);
  });

  it("matches case-insensitively in both directions", async () => {
    const a = await account("A");
    await prisma.agent.create({
      data: { name: "x", accountId: a, repos: ["Acme/Widgets"] },
    });
    const body = await lookup(["acme/WIDGETS"]);
    expect(body.repos).toEqual([{ repo: "acme/WIDGETS", accountIds: [a] }]);
  });

  it("counts an agent with no account as the default (oldest) account", async () => {
    const a = await account("A");
    await new Promise((r) => setTimeout(r, 5));
    await account("B");
    await prisma.agent.create({
      data: { name: "x", repos: ["acme/widgets"] },
    });
    const body = await lookup(["acme/widgets"]);
    expect(body.repos).toEqual([{ repo: "acme/widgets", accountIds: [a] }]);
  });

  it("reports the single-account case and resolves no-account agents to it", async () => {
    const a = await account("A");
    await prisma.agent.create({
      data: { name: "x", repos: ["acme/widgets"] },
    });
    const body = await lookup(["acme/widgets"]);
    expect(body.singleAccount).toBe(true);
    expect(body.singleAccountId).toBe(a);
    expect(body.repos).toEqual([{ repo: "acme/widgets", accountIds: [a] }]);
  });

  it("reports no single account when the deployment has no accounts", async () => {
    expect(await lookup([])).toEqual({
      repos: [],
      singleAccount: false,
      singleAccountId: null,
    });
  });

  it("refuses unauthenticated (401) and non-admin (403) callers, and validates the body", async () => {
    const init = (h: Record<string, string>) => ({
      method: "POST",
      headers: h,
      body: JSON.stringify({ repos: ["acme/widgets"] }),
    });
    const anon = await app.request(
      "/account-lookup/by-repos",
      init({ "Content-Type": "application/json" }),
    );
    expect(anon.status).toBe(401);
    const scoped = await app.request(
      "/account-lookup/by-repos",
      init({ ...headers, Authorization: "Bearer scoped" }),
    );
    expect(scoped.status).toBe(403);
    const bad = await app.request("/account-lookup/by-repos", {
      method: "POST",
      headers,
      body: JSON.stringify({ repos: "nope" }),
    });
    expect(bad.status).toBe(400);
  });
});
