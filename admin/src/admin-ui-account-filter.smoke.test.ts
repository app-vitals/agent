/**
 * admin/src/admin-ui-account-filter.smoke.test.ts
 * Navbar account selection on the Agents and Chat pages: two accounts; admin
 * sees all or one account's agents (cookie default, ?account=/?accountId=
 * override), owners and members are pinned. Chat thread/message/upload routes keep their access check
 * regardless of the selection.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { makeMockDeps, makeSessionCookie } from "./admin-ui.fixtures.ts";
import { type AdminUIDeps, createAdminUIApp } from "./admin-ui.ts";
import type { ChatClient, ChatThread } from "./http-chat-client.ts";

const ACCOUNT_COOKIE = "admin_account";
const SECRET = "test-admin-session-secret-32-bytes!";
const ACCOUNTS = [
  { id: "acct-one", name: "Account One" },
  { id: "acct-two", name: "Account Two" },
];
const AGENTS = [
  { id: "agent-one", name: "Alpha Agent", accountId: "acct-one" },
  { id: "agent-two", name: "Bravo Agent", accountId: "acct-two" },
];

type Role = "admin" | "owner" | "member";
const EMAIL: Record<Role, string> = {
  admin: "admin@example.com",
  owner: "owner@example.com",
  member: "member@example.com",
};
const cookies = {} as Record<Role, string>;

beforeAll(async () => {
  for (const role of ["admin", "owner", "member"] as Role[]) {
    cookies[role] = await makeSessionCookie(
      SECRET,
      `sub-${role}`,
      EMAIL[role],
      role === "admin",
    );
  }
});

const thread = (agentId: string): ChatThread => ({
  id: `thread-${agentId}`,
  agentId,
  title: "Thread",
  memberId: null,
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z",
});

function deps(): AdminUIDeps {
  const base = makeMockDeps();
  const full = AGENTS.map((a) => ({
    ...a,
    slackId: null,
    createdAt: new Date("2024-01-01"),
  }));
  const chatClient: ChatClient = {
    listThreads: async (agentId: string) => ({
      threads: [thread(agentId)],
      total: 1,
      limit: 50,
      offset: 0,
    }),
    getThread: async (id: string) => thread(id.replace("thread-", "")),
    createThread: async (agentId: string) => thread(agentId),
    updateThread: async (id: string) => thread(id.replace("thread-", "")),
    deleteThread: async () => {},
    listMessages: async () => ({
      messages: [],
      total: 0,
      limit: 50,
      offset: 0,
    }),
    createMessage: async () => {
      throw new Error("unused");
    },
    getThreadStats: async () => ({
      messageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCostUsd: 0,
    }),
    getAttachment: async () => null,
  } as ChatClient;
  return makeMockDeps({
    sessionSecret: SECRET,
    accountCookieName: ACCOUNT_COOKIE,
    chatClient,
    accountServices: {
      accounts: {
        getByMemberEmail: async () => null,
        getWithCounts: async (id: string) => ({
          id,
          agentCount: 0,
          maxAgents: 10,
        }),
        listWithCounts: async () => ACCOUNTS,
      },
      members: {
        getByEmail: async (email: string) =>
          email === EMAIL.owner
            ? { role: "owner" }
            : email === EMAIL.member
              ? { role: "member" }
              : null,
      },
    } as never,
    callerScopeResolver: async (email: string, isAdmin: boolean) =>
      isAdmin || email === EMAIL.admin
        ? { kind: "all" }
        : {
            kind: "scoped",
            accountId: email === EMAIL.owner ? "acct-one" : null,
            agentIds: ["agent-one"],
          },
    agentService: {
      ...base.agentService,
      listAll: async () => full as never,
      listByIds: async (ids: string[]) =>
        full.filter((a) => ids.includes(a.id)) as never,
      listOptions: async () => AGENTS,
    },
  });
}

async function get(
  role: Role,
  path: string,
  accountCookie?: string,
): Promise<string> {
  const cookie = `admin_session=${cookies[role]}${
    accountCookie ? `; ${ACCOUNT_COOKIE}=${accountCookie}` : ""
  }`;
  const res = await createAdminUIApp(deps()).request(path, {
    headers: { Cookie: cookie },
  });
  expect(res.status).toBe(200);
  return res.text();
}

describe.each(["/admin/agents", "/admin/chat"] as const)(
  "%s account selection",
  (path) => {
    it("admin: all accounts by default, no inline picker", async () => {
      const html = await get("admin", path);
      expect(html).toContain("Alpha Agent");
      expect(html).toContain("Bravo Agent");
      expect(html).not.toContain('class="account-filter"');
    });

    it("admin: the cookie selects the account", async () => {
      const html = await get("admin", path, "acct-two");
      expect(html).toContain("Bravo Agent");
      expect(html).not.toContain("Alpha Agent");
    });

    for (const param of ["account", "accountId"]) {
      it(`admin: ?${param}= overrides the cookie`, async () => {
        const html = await get(
          "admin",
          `${path}?${param}=acct-one`,
          "acct-two",
        );
        expect(html).toContain("Alpha Agent");
        expect(html).not.toContain("Bravo Agent");
      });

      it(`admin: unknown ?${param}= falls back to all accounts`, async () => {
        const html = await get("admin", `${path}?${param}=nope`, "acct-two");
        expect(html).toContain("Alpha Agent");
        expect(html).toContain("Bravo Agent");
      });
    }

    it("admin: an unknown cookie falls back to all accounts", async () => {
      const html = await get("admin", path, "nope");
      expect(html).toContain("Alpha Agent");
      expect(html).toContain("Bravo Agent");
    });

    for (const role of ["owner", "member"] as Role[]) {
      it(`${role}: pinned, selection ignored`, async () => {
        const html = await get(role, `${path}?account=acct-two`, "acct-two");
        expect(html).toContain("Alpha Agent");
        expect(html).not.toContain("Bravo Agent");
      });
    }
  },
);

describe("Chat page account selection", () => {
  it("admin: an agent outside the selected account is ignored", async () => {
    const html = await get(
      "admin",
      "/admin/chat?agentId=agent-two",
      "acct-one",
    );
    expect(html).toContain("Alpha Agent");
    expect(html).not.toContain("Bravo Agent");
    expect(html).not.toContain('name="q"');
  });

  it("access checks are unchanged by the selection", async () => {
    const app = createAdminUIApp(deps());
    for (const role of ["owner", "member"] as Role[]) {
      const res = await app.request(
        "/admin/chat/agent-two/threads/thread-agent-two?accountId=acct-two",
        { headers: { Cookie: `admin_session=${cookies[role]}` } },
      );
      expect(res.status).toBe(403);
    }
    const up = await app.request(
      "/admin/chat/agent-two/threads/thread-agent-two/messages/upload?accountId=acct-one",
      {
        method: "POST",
        headers: { Cookie: `admin_session=${cookies.member}` },
        body: new FormData(),
      },
    );
    expect(up.status).toBe(403);
    const adminRes = await app.request(
      "/admin/chat/agent-two/threads/thread-agent-two?accountId=acct-one",
      { headers: { Cookie: `admin_session=${cookies.admin}` } },
    );
    expect(adminRes.status).toBe(200);
  });
});
