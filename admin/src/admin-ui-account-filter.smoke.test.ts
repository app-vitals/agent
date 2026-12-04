/**
 * admin/src/admin-ui-account-filter.smoke.test.ts
 * Admin account filter on the Agents and Chat pages: two accounts; admin sees
 * all or one account's agents, owners and members are pinned and see no
 * selector. Chat thread/message/upload routes keep their access check
 * regardless of the selection.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { makeMockDeps, makeSessionCookie } from "./admin-ui.fixtures.ts";
import { type AdminUIDeps, createAdminUIApp } from "./admin-ui.ts";
import type { ChatClient, ChatThread } from "./http-chat-client.ts";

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
    chatClient,
    accountServices: {
      accounts: {
        getByMemberEmail: async () => null,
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

async function get(role: Role, path: string): Promise<string> {
  const res = await createAdminUIApp(deps()).request(path, {
    headers: { Cookie: `admin_session=${cookies[role]}` },
  });
  expect(res.status).toBe(200);
  return res.text();
}

describe("Agents page account filter", () => {
  it("admin: all accounts by default, with the selector", async () => {
    const html = await get("admin", "/admin/agents");
    expect(html).toContain("Alpha Agent");
    expect(html).toContain("Bravo Agent");
    expect(html).toContain('class="account-filter"');
    expect(html).toContain("All accounts");
  });

  for (const [id, shown, hidden] of [
    ["acct-one", "Alpha Agent", "Bravo Agent"],
    ["acct-two", "Bravo Agent", "Alpha Agent"],
  ] as const) {
    it(`admin: ${id} shows only its agents`, async () => {
      const html = await get("admin", `/admin/agents?accountId=${id}`);
      expect(html).toContain(shown);
      expect(html).not.toContain(hidden);
      expect(html).toContain(`<option value="${id}" selected>`);
    });
  }

  it("admin: an unknown account falls back to all accounts", async () => {
    const html = await get("admin", "/admin/agents?accountId=nope");
    expect(html).toContain("Alpha Agent");
    expect(html).toContain("Bravo Agent");
  });

  for (const role of ["owner", "member"] as Role[]) {
    it(`${role}: pinned, no selector, accountId ignored`, async () => {
      const html = await get(role, "/admin/agents?accountId=acct-two");
      expect(html).toContain("Alpha Agent");
      expect(html).not.toContain("Bravo Agent");
      expect(html).not.toContain('class="account-filter"');
    });
  }
});

describe("Chat page account filter", () => {
  it("admin: all agents by default, with the selector", async () => {
    const html = await get("admin", "/admin/chat");
    expect(html).toContain("Alpha Agent");
    expect(html).toContain("Bravo Agent");
    expect(html).toContain('class="account-filter"');
  });

  for (const [id, shown, hidden] of [
    ["acct-one", "Alpha Agent", "Bravo Agent"],
    ["acct-two", "Bravo Agent", "Alpha Agent"],
  ] as const) {
    it(`admin: ${id} narrows the agent picker`, async () => {
      const html = await get("admin", `/admin/chat?accountId=${id}`);
      expect(html).toContain(shown);
      expect(html).not.toContain(hidden);
    });
  }

  it("admin: the selection is carried by the picker and search forms", async () => {
    const html = await get(
      "admin",
      "/admin/chat?accountId=acct-one&agentId=agent-one",
    );
    expect(html).toContain('name="accountId" value="acct-one"');
  });

  it("admin: an agent outside the selected account is ignored", async () => {
    const html = await get(
      "admin",
      "/admin/chat?accountId=acct-one&agentId=agent-two",
    );
    expect(html).toContain("Alpha Agent");
    expect(html).not.toContain("Bravo Agent");
    expect(html).not.toContain('name="q"');
  });

  for (const role of ["owner", "member"] as Role[]) {
    it(`${role}: pinned, no selector`, async () => {
      const html = await get(role, "/admin/chat?accountId=acct-two");
      expect(html).toContain("Alpha Agent");
      expect(html).not.toContain("Bravo Agent");
      expect(html).not.toContain('class="account-filter"');
    });
  }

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
