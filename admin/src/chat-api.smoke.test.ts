/**
 * admin/src/chat-api.smoke.test.ts
 *
 * Smoke tests for the admin chat API (chat-api.ts) over in-memory fakes:
 * status and body per credential and per role, the refusals (unknown
 * person, no access, suspended account, ask threads, titles, user
 * attachments), the per-person rate limit (429), 413 passthrough, idempotent
 * replays, the audit entry, and that the chat key is useless elsewhere.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import type { AgentTokenValidated } from "./agent-tokens.ts";
import { type AdminDeps, createAdminApp } from "./agents-api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import type { AuditEventInput } from "./audit-recorder.ts";
import { createCallerScopeResolver } from "./caller-scope.ts";
import { createChatApiApp } from "./chat-api.ts";
import {
  type ChatClient,
  type ChatMessage,
  type ChatThread,
  MessageTooLongError,
} from "./http-chat-client.ts";
import { mountPlatformApis, type PlatformApiDeps } from "./platform-routes.ts";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const SESSION_SECRET = "chat-api-smoke-session-secret-32b!";
const TOKENS = {
  chat: "tok-chat",
  all: "tok-all",
  agentKey: "tok-agent-key",
  read: "tok-read",
  ops: "tok-ops",
  agentDb: "tok-agent-db",
};
const KEYS = parseAdminApiKeys(
  [
    `mcp:${TOKENS.chat}:chat`,
    `root:${TOKENS.all}:*`,
    `svc:${TOKENS.agentKey}:agent-1`,
    `ro:${TOKENS.read}:platform.read`,
    `op:${TOKENS.ops}:platform.ops`,
  ].join(","),
);
const agentTokenService = {
  validate: async (raw: string): Promise<AgentTokenValidated | null> =>
    raw === TOKENS.agentDb
      ? ({ agentId: "agent-1", kind: "runtime" } as AgentTokenValidated)
      : null,
};

const ADMIN = "admin@example.com";
const OWNER = "owner@example.com";
const MEMBER = "member@example.com";
const OTHER_OWNER = "other@example.com";
const SUSPENDED_OWNER = "paused@example.com";
const NOBODY = "nobody@example.com";

const AGENTS = [
  { id: "agent-1", name: "Alpha", accountId: "acct-a" },
  { id: "agent-2", name: "Beta", accountId: "acct-a" },
  { id: "agent-3", name: "Gamma", accountId: "acct-b" },
  { id: "agent-s", name: "Sleepy", accountId: "acct-s" },
];

interface World {
  memberships: Record<string, { accountId: string; role: string }>;
  agentMembers: Record<string, string[]>;
  statuses: Record<string, string>;
  threads: ChatThread[];
  messages: ChatMessage[];
  sendTimes: string[];
  /** Whose send times `sendTimes` are; other people have none. */
  sendTimesEmail: string;
  sendTimeQueries: { authorEmail: string; since: string; limit: number }[];
  /** An older chat service with no send-times route: the query returns null. */
  sendTimesUnsupported?: boolean;
  threadListOpts: unknown[];
  messageListOpts: { threadId: string; opts: unknown }[];
  calls: string[];
  sendError?: Error;
}

let world: World;

function freshWorld(): World {
  const t = (id: string, agentId: string, kind?: string): ChatThread => ({
    id,
    agentId,
    title: `Thread ${id}`,
    memberId: null,
    kind: kind ?? null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-01T00:02:00.000Z",
    createdByEmail: OWNER,
    origin: "console",
  });
  return {
    memberships: {
      [OWNER]: { accountId: "acct-a", role: "owner" },
      [MEMBER]: { accountId: "acct-a", role: "member" },
      [OTHER_OWNER]: { accountId: "acct-b", role: "owner" },
      [SUSPENDED_OWNER]: { accountId: "acct-s", role: "owner" },
    },
    agentMembers: { [MEMBER]: ["agent-1"] },
    statuses: { "acct-a": "active", "acct-b": "active", "acct-s": "suspended" },
    threads: [
      t("thread-1", "agent-1"),
      t("ask-1", "agent-1", "ask"),
      t("thread-3", "agent-3"),
      t("thread-s", "agent-s"),
    ],
    messages: [
      msg({
        id: "u1",
        threadId: "thread-1",
        repliedAt: "2026-01-01T00:01:00Z",
      }),
      msg({
        id: "r1",
        threadId: "thread-1",
        role: "assistant",
        body: "Done [upload:/work/report.txt] [react:tada]",
        createdAt: "2026-01-01T00:01:00.000Z",
        inReplyToMessageId: "u1",
        attachmentFilename: "report.txt",
        attachmentSize: 4,
      }),
      msg({
        id: "u2",
        threadId: "thread-1",
        createdAt: "2026-01-01T00:02:00.000Z",
        claimed: true,
        claimedBy: "agent-1",
        claimedAt: "2026-01-01T00:02:00.000Z",
        heartbeatAt: "2026-01-01T00:02:30.000Z",
        progressPhase: "thinking",
        attachmentFilename: "mine.txt",
        attachmentSize: 3,
      }),
      msg({ id: "a1", threadId: "ask-1" }),
      msg({ id: "s1", threadId: "thread-s" }),
    ],
    sendTimes: [],
    sendTimesEmail: OWNER,
    sendTimeQueries: [],
    threadListOpts: [],
    messageListOpts: [],
    calls: [],
  };
}

function msg(over: Partial<ChatMessage> & { id: string; threadId: string }) {
  return {
    role: "user",
    body: "hello",
    createdAt: "2026-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
    ...over,
  } as ChatMessage;
}

const NOW = new Date("2026-01-01T00:03:00.000Z");

function fakeChat(): ChatClient {
  let n = 0;
  const newMessage = (threadId: string, body: string, email?: string) => {
    const m = msg({
      id: `new-${++n}`,
      threadId,
      body,
      createdAt: NOW.toISOString(),
      authorEmail: email ?? null,
      origin: "mcp",
    });
    world.messages.push(m);
    return m;
  };
  const replays = new Map<string, ChatMessage>();
  return {
    listThreads: async (agentId, opts) => {
      world.calls.push("listThreads");
      world.threadListOpts.push(opts);
      const threads = world.threads.filter((t) => t.agentId === agentId);
      return {
        threads,
        total: threads.length,
        limit: 20,
        offset: 0,
        nextCursor: null,
      };
    },
    getThread: async (id) => {
      const t = world.threads.find((x) => x.id === id);
      if (!t) throw new Error("not found");
      return t;
    },
    createThread: async () => {
      throw new Error("not used");
    },
    updateThread: async (id, data) => {
      world.calls.push("updateThread");
      const t = world.threads.find((x) => x.id === id) as ChatThread;
      t.title = data.title ?? t.title;
      return t;
    },
    deleteThread: async () => {
      throw new Error("no delete through the chat API");
    },
    listMessages: async (threadId, opts) => {
      world.messageListOpts.push({ threadId, opts });
      const all = world.messages
        .filter((m) => m.threadId === threadId)
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      const ordered = opts?.order === "desc" ? [...all].reverse() : all;
      return {
        messages: ordered.slice(0, opts?.limit ?? 50),
        total: all.length,
        limit: 50,
        offset: 0,
        nextCursor: null,
      };
    },
    createMessage: async () => {
      throw new Error("chat API sends use sendUserMessage");
    },
    getThreadStats: async () => ({
      messageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCostUsd: 0,
    }),
    getAttachment: async (_t, id) => {
      world.calls.push(`getAttachment:${id}`);
      return {
        bytes: new Uint8Array(Buffer.from("data")),
        filename: "report.txt",
      };
    },
    getMessage: async (threadId, id) =>
      world.messages.find((m) => m.id === id && m.threadId === threadId) ??
      null,
    cancelMessage: async (threadId, id) => {
      world.calls.push(`cancel:${id}`);
      const m = world.messages.find(
        (x) => x.id === id && x.threadId === threadId,
      );
      if (!m) return null;
      m.cancelRequestedAt = NOW.toISOString();
      return m;
    },
    sendUserMessage: async (opts) => {
      if (world.sendError) throw world.sendError;
      const key = `${opts.authorship?.authorEmail}:${opts.clientRequestId}`;
      const prior = opts.clientRequestId ? replays.get(key) : undefined;
      if (prior) return { message: prior, replayed: true };
      const m = newMessage(
        opts.threadId,
        opts.body,
        opts.authorship?.authorEmail,
      );
      if (opts.attachment) {
        m.attachmentFilename = opts.attachment.filename;
        m.attachmentSize = opts.attachment.size;
      }
      if (opts.clientRequestId) replays.set(key, m);
      return { message: m, replayed: false };
    },
    startThreadAndSend: async (opts) => {
      if (world.sendError) throw world.sendError;
      const thread: ChatThread = {
        id: `started-${world.threads.length + 1}`,
        agentId: opts.agentId,
        title: opts.title ?? null,
        memberId: null,
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
        createdByEmail: opts.authorship?.authorEmail ?? null,
        origin: "mcp",
      };
      world.threads.push(thread);
      const message = newMessage(
        thread.id,
        opts.body,
        opts.authorship?.authorEmail,
      );
      return { thread, message, replayed: false };
    },
    listAuthorSendTimes: async (authorEmail, since, limit) => {
      world.sendTimeQueries.push({
        authorEmail,
        since: since.toISOString(),
        limit,
      });
      if (world.sendTimesUnsupported) return null;
      return authorEmail === world.sendTimesEmail ? world.sendTimes : [];
    },
    listMessagesAfter: async (threadId, after, limit) =>
      world.messages
        .filter(
          (m) =>
            m.threadId === threadId &&
            m.id !== after.id &&
            Date.parse(m.createdAt) >= Date.parse(after.createdAt),
        )
        .slice(0, limit),
  };
}

const resolver = createCallerScopeResolver({
  getAccountIdByEmail: async (e) => world.memberships[e]?.accountId ?? null,
  listAgentIdsByAccount: async (accountId) =>
    AGENTS.filter((a) => a.accountId === accountId).map((a) => a.id),
  listMemberAgentIds: async (e) => world.agentMembers[e] ?? [],
  getAccountMembershipByEmail: async (e) => world.memberships[e] ?? null,
});

function chatApiDeps(publicBaseUrl?: string) {
  return {
    chatClient: fakeChat(),
    agents: {
      listOptions: async () => AGENTS,
      getDetail: async (id: string) => AGENTS.find((a) => a.id === id) ?? null,
    },
    callerScopeResolver: resolver,
    isAdminEmail: (e: string) => e === ADMIN,
    getAccountStatus: async (id: string) => world.statuses[id] ?? null,
    config: {
      sendsPerMinute: 3,
      ...(publicBaseUrl ? { publicBaseUrl } : {}),
    },
    now: () => NOW,
    sessionSecret: SESSION_SECRET,
    adminApiKeys: KEYS,
    agentTokenService,
  };
}

let recorded: AuditEventInput[] = [];

function buildRoot(publicBaseUrl?: string): Hono {
  const root = new Hono();
  root.use(
    "*",
    auditMiddleware({
      recorder: {
        record: async (e: AuditEventInput) => {
          recorded.push(e);
        },
      },
      actions: AUDIT_ACTIONS,
    }),
  );
  root.route("/", createChatApiApp(chatApiDeps(publicBaseUrl)));
  return root;
}

let app: Hono;

beforeEach(() => {
  world = freshWorld();
  recorded = [];
  app = buildRoot("https://admin.example.com");
});

interface CallOptions {
  token?: string | null;
  person?: string | null;
  body?: unknown;
  cookie?: string;
}

function call(method: string, path: string, opts: CallOptions = {}) {
  const headers: Record<string, string> = {};
  const token = opts.token === undefined ? TOKENS.chat : opts.token;
  if (token) headers.Authorization = `Bearer ${token}`;
  const person = opts.person === undefined ? OWNER : opts.person;
  if (person) headers["X-Chat-Person-Email"] = person;
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  return app.request(path, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

const START = "/chat-api/agents/agent-1/threads";
const SEND = "/chat-api/agents/agent-1/threads/thread-1/messages";
const startBody = { title: "Release", text: "Is it blocked?" };

// ─── Credentials ──────────────────────────────────────────────────────────────

describe("credentials", () => {
  it("the chat key is admitted", async () => {
    expect((await call("GET", "/chat-api/agents")).status).toBe(200);
  });

  it("no credential is 401", async () => {
    expect(
      (await call("GET", "/chat-api/agents", { token: null })).status,
    ).toBe(401);
  });

  for (const [label, token] of [
    ["all-access key", TOKENS.all],
    ["agent key", TOKENS.agentKey],
    ["agent token", TOKENS.agentDb],
    ["platform read key", TOKENS.read],
    ["platform ops key", TOKENS.ops],
  ] as const) {
    it(`refuses the ${label} with 403 on reads and writes`, async () => {
      for (const [method, path, body] of [
        ["GET", "/chat-api/agents", undefined],
        ["GET", "/chat-api/agents/agent-1/threads", undefined],
        ["POST", START, startBody],
        ["POST", SEND, { text: "hi" }],
        ["PATCH", "/chat-api/agents/agent-1/threads/thread-1", { title: "x" }],
        ["POST", `${SEND}/u2/cancel`, undefined],
      ] as const) {
        const res = await call(method, path, { token, body });
        expect(res.status).toBe(403);
      }
    });
  }

  it("refuses an admin session cookie", async () => {
    const jwt = await sign(
      {
        userId: "u-1",
        email: ADMIN,
        isAdmin: true,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    const res = await call("GET", "/chat-api/agents", {
      token: null,
      cookie: `admin_session=${jwt}`,
    });
    expect(res.status).toBe(403);
  });

  it("no agent-authenticated path stores a message", async () => {
    for (const token of [TOKENS.agentKey, TOKENS.agentDb]) {
      expect(
        (await call("POST", START, { token, body: startBody })).status,
      ).toBe(403);
      expect(
        (await call("POST", SEND, { token, body: { text: "hi" } })).status,
      ).toBe(403);
    }
    expect(world.messages.filter((m) => m.id.startsWith("new-"))).toEqual([]);
  });

  it("the chat key is refused with 403 on non-chat admin routes", async () => {
    const root = new Hono();
    mountPlatformApis(root, {
      runtime: {
        agentEnvService: { getConfigBundle: async () => null },
        agentCronJobService: { list: async () => [] },
        agentService: { getById: async () => null },
        agentPluginService: { listEnabled: async () => [] },
        adminApiKeys: KEYS,
        agentTokenService,
        sessionSecret: SESSION_SECRET,
      },
      adminApi: {
        agentService: { exists: async () => true },
        agentTokenService,
        agentMemberService: { listByEmail: async () => [] },
        agentEnvService: {},
        sessionSecret: SESSION_SECRET,
        adminApiKeys: KEYS,
      } as unknown as AdminDeps,
      accounts: {
        accountService: {} as never,
        accountLifecycle: {} as never,
        sessionSecret: SESSION_SECRET,
        adminApiKeys: KEYS,
        agentTokenService,
      },
      principals: {
        lookup: {} as never,
        sessionSecret: SESSION_SECRET,
        adminApiKeys: KEYS,
        agentTokenService,
      },
      templates: {
        templateService: {} as never,
        sessionSecret: SESSION_SECRET,
        adminApiKeys: KEYS,
        agentTokenService,
      },
      githubEnterprise: {
        appService: {} as never,
        agentService: {} as never,
        agentGitHubAppService: {} as never,
        sessionSecret: SESSION_SECRET,
        adminApiKeys: KEYS,
        agentTokenService,
      },
      chatApi: chatApiDeps(),
    } as unknown as PlatformApiDeps);
    for (const [method, path] of [
      ["GET", "/agents"],
      ["GET", "/agents/agent-1/envs"],
      ["GET", "/agents/agent-1/config"],
      ["POST", "/agents/agent-1/ask"],
      ["GET", "/agents/chat/envs"],
      ["GET", "/accounts"],
      ["POST", "/principals/lookup"],
      ["GET", "/templates"],
    ] as const) {
      const res = await root.request(path, {
        method,
        headers: { Authorization: `Bearer ${TOKENS.chat}` },
      });
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
    }
    // The mounted chat API itself still admits it.
    const ok = await root.request("/chat-api/agents", {
      headers: {
        Authorization: `Bearer ${TOKENS.chat}`,
        "X-Chat-Person-Email": OWNER,
      },
    });
    expect(ok.status).toBe(200);
  });

  it("the admin API app refuses the chat key on an agent route", async () => {
    const admin = createAdminApp({
      agentService: { exists: async () => true },
      agentTokenService,
      agentMemberService: { listByEmail: async () => [] },
      agentEnvService: {},
      sessionSecret: SESSION_SECRET,
      adminApiKeys: KEYS,
    } as unknown as AdminDeps);
    const res = await admin.request("/agents/agent-1/envs", {
      headers: { Authorization: `Bearer ${TOKENS.chat}` },
    });
    expect(res.status).toBe(403);
  });
});

// ─── People and roles ─────────────────────────────────────────────────────────

describe("acting person", () => {
  const agentIds = async (person: string) =>
    (
      (await (await call("GET", "/chat-api/agents", { person })).json()) as {
        agents: { id: string }[];
      }
    ).agents.map((a) => a.id);

  it("admin sees every agent, owner their account, member their memberships", async () => {
    expect(await agentIds(ADMIN)).toEqual(AGENTS.map((a) => a.id));
    expect(await agentIds(OWNER)).toEqual(["agent-1", "agent-2"]);
    expect(await agentIds(MEMBER)).toEqual(["agent-1"]);
    expect(await agentIds(OTHER_OWNER)).toEqual(["agent-3"]);
  });

  it("requires the person header", async () => {
    const res = await call("GET", "/chat-api/agents", { person: null });
    expect(res.status).toBe(400);
  });

  it("refuses an unknown person", async () => {
    const res = await call("GET", "/chat-api/agents", { person: NOBODY });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Unknown person" });
  });

  it("no access and no such agent get the same status and body", async () => {
    const noAccess = await call("GET", "/chat-api/agents/agent-3/threads", {
      person: MEMBER,
    });
    const missing = await call("GET", "/chat-api/agents/agent-404/threads", {
      person: MEMBER,
    });
    expect(noAccess.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await noAccess.json()).toEqual(await missing.json());
    const startNoAccess = await call(
      "POST",
      "/chat-api/agents/agent-3/threads",
      {
        person: MEMBER,
        body: startBody,
      },
    );
    const startMissing = await call(
      "POST",
      "/chat-api/agents/agent-404/threads",
      {
        person: MEMBER,
        body: startBody,
      },
    );
    expect(startNoAccess.status).toBe(startMissing.status);
    expect(await startNoAccess.json()).toEqual(await startMissing.json());
  });

  it("a body claiming an admin flag does not widen access", async () => {
    const res = await call("POST", "/chat-api/agents/agent-3/threads", {
      person: MEMBER,
      body: { ...startBody, isAdmin: true, role: "admin", admin: true },
    });
    expect(res.status).toBe(404);
    const list = await call("GET", "/chat-api/agents/agent-3/threads", {
      person: MEMBER,
      body: undefined,
    });
    expect(list.status).toBe(404);
  });

  it("a removed member is refused on the next request, with no token revoked", async () => {
    const before = await call("GET", "/chat-api/agents/agent-1/threads", {
      person: MEMBER,
    });
    expect(before.status).toBe(200);
    world.agentMembers[MEMBER] = [];
    const after = await call("GET", "/chat-api/agents/agent-1/threads", {
      person: MEMBER,
    });
    expect(after.status).toBe(404);
    // The same chat key keeps working for others: nothing was revoked.
    expect(
      (await call("GET", "/chat-api/agents/agent-1/threads", { person: OWNER }))
        .status,
    ).toBe(200);
  });

  it("a thread of another agent is not found through this agent", async () => {
    const res = await call("GET", "/chat-api/agents/agent-1/threads/thread-3", {
      person: ADMIN,
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Thread not found" });
  });
});

// ─── Suspended account ────────────────────────────────────────────────────────

describe("suspended account owner", () => {
  const P = { person: SUSPENDED_OWNER };
  const BASE = "/chat-api/agents/agent-s/threads";

  it("can list agents (send not allowed, with why) and read threads", async () => {
    const agents = (await (
      await call("GET", "/chat-api/agents", P)
    ).json()) as {
      agents: { id: string; sendAllowed: boolean; sendBlockedReason: string }[];
    };
    expect(agents.agents).toHaveLength(1);
    expect(agents.agents[0]?.sendAllowed).toBe(false);
    expect(agents.agents[0]?.sendBlockedReason).toContain("suspended");
    expect((await call("GET", BASE, P)).status).toBe(200);
    expect((await call("GET", `${BASE}/thread-s`, P)).status).toBe(200);
  });

  it("is refused send, start, rename and cancel with the reason", async () => {
    for (const [method, path, body] of [
      ["POST", BASE, startBody],
      ["POST", `${BASE}/thread-s/messages`, { text: "hi" }],
      ["PATCH", `${BASE}/thread-s`, { title: "New" }],
      ["POST", `${BASE}/thread-s/messages/s1/cancel`, undefined],
    ] as const) {
      const res = await call(method, path, { ...P, body });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toContain(
        "suspended",
      );
    }
    expect(world.messages.filter((m) => m.id.startsWith("new-"))).toEqual([]);
    expect(world.calls).not.toContain("updateThread");
    expect(world.calls.filter((c) => c.startsWith("cancel"))).toEqual([]);
  });
});

// ─── Ask threads, titles ──────────────────────────────────────────────────────

describe("ask threads", () => {
  it("cannot be started", async () => {
    const res = await call("POST", START, {
      body: { ...startBody, kind: "ask" },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("ask");
  });

  it("are listed flagged by kind and readable", async () => {
    const list = (await (
      await call("GET", "/chat-api/agents/agent-1/threads")
    ).json()) as { threads: { id: string; kind: string | null }[] };
    expect(list.threads.find((t) => t.id === "ask-1")?.kind).toBe("ask");
    const res = await call("GET", "/chat-api/agents/agent-1/threads/ask-1");
    expect(res.status).toBe(200);
  });

  it("refuse send, rename and cancel", async () => {
    const base = "/chat-api/agents/agent-1/threads/ask-1";
    for (const [method, path, body] of [
      ["POST", `${base}/messages`, { text: "hi" }],
      ["PATCH", base, { title: "x" }],
      ["POST", `${base}/messages/a1/cancel`, undefined],
    ] as const) {
      expect((await call(method, path, { body })).status).toBe(403);
    }
    expect(world.calls.filter((c) => c.startsWith("cancel"))).toEqual([]);
  });
});

describe("titles", () => {
  for (const [label, title] of [
    ["missing", undefined],
    ["blank", "   "],
    ["over 80 characters", "x".repeat(81)],
  ] as const) {
    it(`refuses a ${label} title with the rule`, async () => {
      const res = await call("POST", START, { body: { text: "hi", title } });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        "title is required: 1 to 80 characters after trimming",
      );
    });
  }

  it("trims and accepts 80 characters", async () => {
    const res = await call("POST", START, {
      body: { text: "hi", title: `  ${"y".repeat(80)}  ` },
    });
    expect(res.status).toBe(201);
    const out = (await res.json()) as { thread: { title: string } };
    expect(out.thread.title).toBe("y".repeat(80));
  });

  it("rename states the same rule", async () => {
    const res = await call(
      "PATCH",
      "/chat-api/agents/agent-1/threads/thread-1",
      {
        body: { title: "" },
      },
    );
    expect(res.status).toBe(400);
    expect(world.calls).not.toContain("updateThread");
  });
});

// ─── Sends ────────────────────────────────────────────────────────────────────

describe("sending", () => {
  it("start returns thread, message, state and link; records origin mcp", async () => {
    const res = await call("POST", START, { body: startBody });
    expect(res.status).toBe(201);
    const out = (await res.json()) as {
      thread: { id: string; link: string; state: { state: string } };
      message: {
        authorEmail: string;
        origin: string;
        state: { state: string };
      };
    };
    expect(out.thread.link).toBe(
      `https://admin.example.com/admin/chat/agent-1/threads/${out.thread.id}`,
    );
    expect(out.message.authorEmail).toBe(OWNER);
    expect(out.message.origin).toBe("mcp");
    expect(out.message.state.state).toBe("queued");
    expect(out.thread.state.state).toBe("queued");
  });

  it("a repeated clientRequestId returns the original message with 200", async () => {
    const body = { text: "hi", clientRequestId: "req-1" };
    const first = await call("POST", SEND, { body });
    const again = await call("POST", SEND, { body });
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    const a = (await first.json()) as { message: { id: string } };
    const b = (await again.json()) as { message: { id: string } };
    expect(b.message.id).toBe(a.message.id);
  });

  it("sends an inline text file", async () => {
    const res = await call("POST", SEND, {
      body: { text: "spec", file: { name: "spec.md", text: "# Spec" } },
    });
    expect(res.status).toBe(201);
    const out = (await res.json()) as {
      message: { attachment: { filename: string; size: number } };
    };
    expect(out.message.attachment).toEqual({ filename: "spec.md", size: 6 });
  });

  it("refuses a disallowed file type", async () => {
    const res = await call("POST", SEND, {
      body: {
        text: "x",
        file: {
          name: "a.exe",
          contentBase64: "AA==",
          mimeType: "application/x-msdownload",
        },
      },
    });
    expect(res.status).toBe(415);
  });

  it("answers 400, not a server error, for a missing body", async () => {
    const res = await call("POST", SEND);
    expect(res.status).toBe(400);
  });

  it("requires text unless a file is sent", async () => {
    expect((await call("POST", SEND, { body: { text: "  " } })).status).toBe(
      400,
    );
  });

  it("passes the chat service's 413 through", async () => {
    world.sendError = new MessageTooLongError(
      "body exceeds the 50000 character limit",
    );
    const res = await call("POST", SEND, { body: { text: "long" } });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: "body exceeds the 50000 character limit",
    });
  });

  it("answers 429 with a retry time once the person hits the limit", async () => {
    world.sendTimes = [
      "2026-01-01T00:02:50.000Z",
      "2026-01-01T00:02:30.000Z",
      "2026-01-01T00:02:10.000Z",
    ];
    for (const [path, body] of [
      [SEND, { text: "hi" }],
      [START, startBody],
    ] as const) {
      const res = await call("POST", path, { body });
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("10");
      expect(await res.json()).toEqual({
        error: "Too many messages: at most 3 per minute",
        retryAfterSeconds: 10,
        retryAt: "2026-01-01T00:03:10.000Z",
      });
    }
    expect(world.messages.filter((m) => m.id.startsWith("new-"))).toEqual([]);
  });

  it("queries the acting person's sends in the last minute, up to the limit", async () => {
    expect((await call("POST", SEND, { body: { text: "hi" } })).status).toBe(
      201,
    );
    expect(world.sendTimeQueries).toEqual([
      { authorEmail: OWNER, since: "2026-01-01T00:02:00.000Z", limit: 3 },
    ]);
  });

  it("another person's sends do not count against the acting person", async () => {
    world.sendTimesEmail = OTHER_OWNER;
    world.sendTimes = [
      "2026-01-01T00:02:50.000Z",
      "2026-01-01T00:02:30.000Z",
      "2026-01-01T00:02:10.000Z",
    ];
    expect((await call("POST", SEND, { body: { text: "hi" } })).status).toBe(
      201,
    );
    expect(world.sendTimeQueries.map((q) => q.authorEmail)).toEqual([OWNER]);
  });

  it("sends and starts unlimited against a chat service with no send-times route", async () => {
    world.sendTimesUnsupported = true;
    expect((await call("POST", SEND, { body: { text: "hi" } })).status).toBe(
      201,
    );
    expect((await call("POST", START, { body: startBody })).status).toBe(201);
    expect(world.sendTimeQueries).toHaveLength(2);
  });

  it("sends below the limit", async () => {
    world.sendTimes = ["2026-01-01T00:02:50.000Z", "2026-01-01T00:02:30.000Z"];
    expect((await call("POST", SEND, { body: { text: "hi" } })).status).toBe(
      201,
    );
  });
});

// ─── Reads, state, cancel, attachments ────────────────────────────────────────

describe("reading", () => {
  it("thread page: newest first, markers stripped, states and link", async () => {
    const res = await call("GET", "/chat-api/agents/agent-1/threads/thread-1");
    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      thread: { state: { state: string; phase: string }; link: string };
      messages: {
        id: string;
        text: string;
        uploadedFiles: string[];
        state?: {
          state: string;
          replyId?: string;
          secondsSinceHeartbeat?: number;
        };
      }[];
    };
    expect(out.messages.map((m) => m.id)).toEqual(["u2", "r1", "u1"]);
    expect(out.messages[1]?.text).toBe("Done");
    expect(out.messages[1]?.uploadedFiles).toEqual(["report.txt"]);
    expect(out.messages[2]?.state).toEqual({ state: "replied", replyId: "r1" });
    expect(out.messages[0]?.state?.state).toBe("working");
    expect(out.messages[0]?.state?.secondsSinceHeartbeat).toBe(30);
    expect(out.thread.state.state).toBe("working");
    expect(out.thread.state.phase).toBe("thinking");
    expect(out.thread.link).toBe(
      "https://admin.example.com/admin/chat/agent-1/threads/thread-1",
    );
  });

  it("thread list carries state per thread", async () => {
    const out = (await (
      await call("GET", "/chat-api/agents/agent-1/threads")
    ).json()) as { threads: { id: string; state: { state: string } | null }[] };
    expect(out.threads.find((t) => t.id === "thread-1")?.state?.state).toBe(
      "working",
    );
  });

  it("thread list passes q, activitySince and cursor through", async () => {
    const res = await call(
      "GET",
      "/chat-api/agents/agent-1/threads?q=rel&activitySince=2026-01-01T00:00:00Z&cursor=c1",
    );
    expect(res.status).toBe(200);
    expect(world.threadListOpts).toEqual([
      {
        order: "activity",
        limit: 20,
        q: "rel",
        activitySince: "2026-01-01T00:00:00Z",
        cursor: "c1",
      },
    ]);
  });

  it("thread list refuses an unparseable activitySince with 400", async () => {
    const res = await call(
      "GET",
      "/chat-api/agents/agent-1/threads?activitySince=nope",
    );
    expect(res.status).toBe(400);
    expect(world.threadListOpts).toEqual([]);
  });

  it("thread page sends the cursor as before", async () => {
    const res = await call(
      "GET",
      "/chat-api/agents/agent-1/threads/thread-1?cursor=c2",
    );
    expect(res.status).toBe(200);
    expect(world.messageListOpts[0]).toEqual({
      threadId: "thread-1",
      opts: { order: "desc", limit: 20, before: "c2" },
    });
  });

  it("omits the console link when the base URL is unset", async () => {
    app = buildRoot();
    const out = (await (
      await call("GET", "/chat-api/agents/agent-1/threads/thread-1")
    ).json()) as { thread: Record<string, unknown> };
    expect("link" in out.thread).toBe(false);
  });

  it("message state includes the reply", async () => {
    const res = await call("GET", `${SEND}/u1`);
    const out = (await res.json()) as {
      message: { state: { state: string } };
      reply: { id: string; text: string };
    };
    expect(out.message.state.state).toBe("replied");
    expect(out.reply).toMatchObject({ id: "r1", text: "Done" });
  });

  it("cancel asks the agent to stop a running reply", async () => {
    const res = await call("POST", `${SEND}/u2/cancel`);
    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      message: { state: { cancelRequested: boolean } };
    };
    expect(out.message.state.cancelRequested).toBe(true);
    expect(world.calls).toContain("cancel:u2");
  });

  it("cancel of an answered message is 409", async () => {
    expect((await call("POST", `${SEND}/u1/cancel`)).status).toBe(409);
  });

  it("fetches an assistant attachment", async () => {
    const res = await call("GET", `${SEND}/r1/attachment`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("data");
  });

  it("refuses a user attachment without touching it", async () => {
    const res = await call("GET", `${SEND}/u2/attachment`);
    expect(res.status).toBe(403);
    expect(world.calls.filter((c) => c.startsWith("getAttachment"))).toEqual(
      [],
    );
  });

  it("has no delete route", async () => {
    const res = await call(
      "DELETE",
      "/chat-api/agents/agent-1/threads/thread-1",
    );
    expect(res.status).toBe(404);
  });
});

// ─── Audit ────────────────────────────────────────────────────────────────────

describe("audit", () => {
  it("records one entry per mutating call naming the person and origin", async () => {
    await call("POST", SEND, { body: { text: "hi" } });
    await call("PATCH", "/chat-api/agents/agent-1/threads/thread-1", {
      body: { title: "Renamed" },
    });
    await call("POST", START, { body: startBody });
    await call("POST", `${SEND}/u2/cancel`);
    expect(recorded.map((e) => e.action)).toEqual([
      "chat.message.send",
      "chat.thread.rename",
      "chat.thread.start",
      "chat.message.cancel",
    ]);
    for (const e of recorded) {
      expect(e.actorScope).toBe("chat");
      expect(e.actorName).toBe("mcp");
      expect(e.agentId).toBe("agent-1");
      expect(e.detail).toEqual({ member: OWNER, origin: "mcp" });
      expect(e.outcome).toBe("success");
    }
    expect(recorded[2]?.targetId).toMatch(/^started-/);
  });

  it("records a refused send as denied, still naming the person", async () => {
    await call("POST", "/chat-api/agents/agent-s/threads/thread-s/messages", {
      person: SUSPENDED_OWNER,
      body: { text: "hi" },
    });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      action: "chat.message.send",
      outcome: "denied",
      detail: { member: SUSPENDED_OWNER, origin: "mcp" },
    });
  });

  it("reads record nothing", async () => {
    await call("GET", "/chat-api/agents/agent-1/threads/thread-1");
    expect(recorded).toEqual([]);
  });
});
