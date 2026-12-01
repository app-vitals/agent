/**
 * admin/src/admin-ui-agent-members.smoke.test.ts
 * POST /admin/agents/:id/members ensures an AccountMember first (ensureAccountMember):
 * success, and the two failures (no account can be chosen, caller may not create).
 * In-memory doubles; the real ensure rules run against a fake client.
 */

import { describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { NoAccountMemberError } from "./agent-members.ts";
import type { CallerScope } from "./caller-scope.ts";
import {
  ensureAccountMember,
  type MemberCreator,
} from "./ensure-account-member.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";

interface Record {
  id: string;
  accountId: string;
  email: string;
  role: string;
}

function setup(opts: {
  agentAccountId: string | null;
  accountIds: string[];
  records?: Record[];
  scope?: CallerScope;
  addThrows?: Error;
}) {
  const records = [...(opts.records ?? [])];
  const added: string[] = [];
  const writes: string[] = [];
  const client = {
    accountMember: {
      findUnique: async ({ where }: { where: { email: string } }) =>
        records.find((r) => r.email === where.email) ?? null,
      upsert: async ({
        create,
      }: {
        create: { accountId: string; email: string; role: string };
      }) => {
        writes.push(create.email);
        const row = { id: `m-${records.length}`, ...create };
        records.push(row);
        return row;
      },
    },
    account: {
      findMany: async () => opts.accountIds.map((id) => ({ id })),
    },
    agentMember: { updateMany: async () => ({ count: 0 }) },
    chatThreadWatch: { updateMany: async () => ({ count: 0 }) },
    pushSubscription: { updateMany: async () => ({ count: 0 }) },
    userNotificationPrefs: { updateMany: async () => ({ count: 0 }) },
  } as unknown as PrismaTransactionClient;

  const base = makeMockDeps();
  const deps = makeMockDeps({
    selfServe: { enabled: true, defaultMaxAgents: 2, contactEmail: "x@y.z" },
    ...(opts.scope
      ? { callerScopeResolver: async () => opts.scope as CallerScope }
      : {}),
    agentService: {
      ...base.agentService,
      getDetail: async (id: string) => {
        const detail = await base.agentService.getDetail(id);
        return detail && { ...detail, accountId: opts.agentAccountId };
      },
    },
    agentMemberService: {
      ...base.agentMemberService,
      add: async (agentId: string, email: string) => {
        if (opts.addThrows) throw opts.addThrows;
        added.push(email);
        return {
          id: "am1",
          agentId,
          email,
          memberId: "member-1",
          createdAt: new Date(),
        };
      },
    },
    ensureAccountMember: (input: {
      email: string;
      agentAccountId: string | null;
      creator?: MemberCreator;
    }) => ensureAccountMember(client, input),
  });
  return { app: createAdminUIApp(deps), records, added, writes };
}

async function post(
  app: ReturnType<typeof setup>["app"],
  admin: boolean,
  email: string,
) {
  const cookie = await makeSessionCookie(
    undefined,
    "sub",
    admin ? "admin@example.com" : "member@example.com",
    admin,
  );
  return app.request(`/admin/agents/${AGENT_ID}/members`, {
    method: "POST",
    body: new URLSearchParams({ email }).toString(),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `admin_session=${cookie}`,
    },
  });
}

const OK_PATH = `/admin/agents/${AGENT_ID}/access`;

describe("POST /admin/agents/:id/members ensures an account member", () => {
  it("creates the record under the agent's account and adds the member", async () => {
    const { app, records, added } = setup({
      agentAccountId: "acct-1",
      accountIds: ["acct-1", "acct-2"],
    });
    const res = await post(app, true, "New@Example.com");
    expect(res.headers.get("Location")).toBe(OK_PATH);
    expect(records).toMatchObject([
      { email: "new@example.com", accountId: "acct-1", role: "member" },
    ]);
    expect(added).toEqual(["new@example.com"]);
  });

  it("reuses an existing record without touching it", async () => {
    const existing = {
      id: "m0",
      accountId: "acct-2",
      email: "e@example.com",
      role: "owner",
    };
    const { app, records, writes, added } = setup({
      agentAccountId: "acct-1",
      accountIds: ["acct-1", "acct-2"],
      records: [existing],
    });
    const res = await post(app, true, "e@example.com");
    expect(res.headers.get("Location")).toBe(OK_PATH);
    expect(records).toEqual([existing]);
    expect(writes).toEqual([]);
    expect(added).toEqual(["e@example.com"]);
  });

  it("shows a clear message and writes nothing when no account can be chosen", async () => {
    const { app, records, added } = setup({
      agentAccountId: null,
      accountIds: ["a", "b"],
    });
    const res = await post(app, true, "n@example.com");
    const location = res.headers.get("Location") ?? "";
    expect(location.startsWith(`${OK_PATH}?error=`)).toBe(true);
    expect(decodeURIComponent(location)).toContain("more than one account");
    expect(records).toEqual([]);
    expect(added).toEqual([]);
  });

  it("denies a member-role caller creating a record: message, nothing written", async () => {
    const { app, records, added } = setup({
      agentAccountId: "acct-1",
      accountIds: ["acct-1"],
      scope: {
        kind: "scoped",
        accountId: "acct-1",
        agentIds: [AGENT_ID],
        role: "member",
      },
    });
    const res = await post(app, false, "n@example.com");
    const location = res.headers.get("Location") ?? "";
    expect(location.startsWith(`${OK_PATH}?error=`)).toBe(true);
    expect(decodeURIComponent(location)).toContain(
      "platform admin or an owner",
    );
    expect(records).toEqual([]);
    expect(added).toEqual([]);
  });

  it("lets an owner of the agent's account create the record", async () => {
    const { app, records } = setup({
      agentAccountId: "acct-1",
      accountIds: ["acct-1"],
      scope: {
        kind: "scoped",
        accountId: "acct-1",
        agentIds: [AGENT_ID],
        role: "owner",
      },
    });
    const res = await post(app, false, "n@example.com");
    expect(res.headers.get("Location")).toBe(OK_PATH);
    expect(records).toHaveLength(1);
  });

  it("shows a not-an-account-member message when add throws NoAccountMemberError", async () => {
    const { app, added } = setup({
      agentAccountId: "acct-1",
      accountIds: ["acct-1"],
      addThrows: new NoAccountMemberError("n@example.com"),
    });
    const res = await post(app, true, "n@example.com");
    const location = res.headers.get("Location") ?? "";
    expect(location.startsWith(`${OK_PATH}?error=`)).toBe(true);
    expect(decodeURIComponent(location)).toContain(
      "n@example.com is not an account member",
    );
    expect(added).toEqual([]);
  });

  it("treats any other add error as already-a-member and redirects cleanly", async () => {
    const { app } = setup({
      agentAccountId: "acct-1",
      accountIds: ["acct-1"],
      addThrows: Object.assign(new Error("dup"), { code: "P2002" }),
    });
    const res = await post(app, true, "n@example.com");
    expect(res.headers.get("Location")).toBe(OK_PATH);
  });
});
