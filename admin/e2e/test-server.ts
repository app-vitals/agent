/**
 * admin/e2e/test-server.ts
 * Admin UI — E2E Test Server (ADM-3.2)
 *
 * Starts a minimal Hono server backed by in-memory mock services so that
 * Playwright tests can exercise the admin UI without a real database or
 * Google OAuth credentials.
 *
 * Usage:
 *   ADMIN_E2E_PORT=3490 bun run admin/e2e/test-server.ts
 *   ADMIN_E2E_AGENTS_MODE=1 ADMIN_E2E_PORT=3490 bun run admin/e2e/test-server.ts
 *   ADMIN_E2E_SETTINGS=1 ADMIN_E2E_PORT=3498 bun run admin/e2e/test-server.ts
 *
 * The server exposes:
 *   GET /health               → 200 OK
 *   GET /admin/login          → login page
 *   GET /admin/agents         → agents list (requires admin_session cookie)
 *   GET /admin/agents/:id     → agent detail (requires admin_session cookie)
 */

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { Hono } from "hono";
import type { AdminUIDeps } from "../src/admin-ui.ts";
import { createAdminUIApp } from "../src/admin-ui.ts";
import {
  type AgentMcpServerView,
  validateMcpServerInput,
} from "../src/agent-mcp-server-contract.ts";
import type {
  ChatClient,
  ChatMessage,
  ChatThread,
} from "../src/http-chat-client.ts";
import {
  defaultMcpOAuthFlowCore,
  McpOAuthConnectService,
  type McpOAuthFlowCore,
} from "../src/mcp-oauth-connect.ts";
import {
  type AuthorizationServerMetadata,
  McpOAuthError,
} from "../src/mcp-oauth-flow.ts";

// ─── Config ───────────────────────────────────────────────────────────────────

// The suite runs without a product specialty: point the specialty lookup at the
// minimal "specialist" fixture next to this file (values already set win).
process.env.SHIPWRIGHT_SPECIALTIES_DIR ||= resolve(
  import.meta.dir,
  "fixtures",
  "specialties",
);
process.env.SHIPWRIGHT_DEFAULT_AGENT_TYPE ||= "specialist";

const ADMIN_E2E_PORT = 3490;
const ADMIN_E2E_SESSION_SECRET =
  process.env.ADMIN_E2E_SESSION_SECRET ?? "e2e-admin-test-secret-32chars!!!";

const ADMIN_E2E_AGENT = {
  id: "agent-e2e-1",
  name: "Test Agent",
  slackId: "U999TEST",
};

// ─── Mock data ────────────────────────────────────────────────────────────────

const MOCK_CRON = {
  id: "cron-e2e-1",
  agentId: ADMIN_E2E_AGENT.id,
  schedule: "0 9 * * 1",
  prompt: "Send the weekly standup summary to the team channel",
  channel: "#general",
  user: null,
  enabled: true,
  name: null,
  system: false,
  silent: false,
  preCheck: null,
  createdAt: new Date("2024-01-01"),
  updatedAt: new Date("2024-01-01"),
};

const MOCK_TOOL = {
  id: "tool-e2e-1",
  agentId: ADMIN_E2E_AGENT.id,
  pattern: "Bash(git:*)",
  enabled: true,
  createdAt: new Date("2024-01-01"),
  updatedAt: new Date("2024-01-01"),
};

const MOCK_TOKEN = {
  id: "token-e2e-1",
  agentId: ADMIN_E2E_AGENT.id,
  token: "hashed-token-value",
  label: "Production token",
  createdAt: new Date("2024-01-01"),
  revokedAt: null,
};

// In-memory AgentMcpServer rows (mcp-proxy 1.2), validated by the real rules.
// Only credential names are kept: the page never needs the values.
const mcpServerRows: AgentMcpServerView[] = [];

// In-memory AgentMarketplace rows (PMK-1.5): one seeded remote row, mutated by
// the add/remove routes so marketplaces-section.e2e.ts sees real round trips.
// Each spec file spawns its own server process, so state never leaks across files.
const marketplaceRows: Array<{
  id: string;
  agentId: string;
  name: string;
  source: string;
  ref: string | null;
  createdAt: Date;
  updatedAt: Date;
}> = [
  {
    id: "mk-e2e-1",
    agentId: ADMIN_E2E_AGENT.id,
    name: "seeded-remote",
    source: "app-vitals/seeded",
    ref: "v1.2.3",
    createdAt: new Date("2024-01-01"),
    updatedAt: new Date("2024-01-01"),
  },
];

// In-memory AgentPlugin rows (PUI-1.2), mutated by the add/remove routes so
// plugins-section.e2e.ts sees real round trips (one server process per spec file).
const pluginRows: Array<{
  id: string;
  agentId: string;
  name: string;
  version: string | null;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}> = [
  {
    id: "pl-e2e-1",
    agentId: ADMIN_E2E_AGENT.id,
    name: "seeded-plugin@seeded-remote",
    version: null,
    enabled: true,
    createdAt: new Date("2024-01-01"),
    updatedAt: new Date("2024-01-01"),
  },
];

// ─── Chat fixtures (CFB-1.3 — chat thread page e2e) ──────────────────────────

const MOCK_CHAT_THREAD: ChatThread = {
  id: "thread-e2e-1",
  agentId: ADMIN_E2E_AGENT.id,
  title: "E2E Test Thread",
  memberId: null,
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z",
};

const MOCK_CHAT_MESSAGES: ChatMessage[] = [
  {
    id: "msg-e2e-1",
    threadId: MOCK_CHAT_THREAD.id,
    role: "user",
    // Long enough to overflow any width well under the 70% max-width cap, so
    // the e2e computed-width assertion (chat-thread-page.e2e.ts) exercises
    // the CSS-driven cap rather than content-driven shrink-to-fit.
    body: "Hello from the e2e test suite — this message body is intentionally long so that its rendered width is capped by the chat-bubble-inner max-width rule rather than shrinking to fit its own content, which lets the e2e test assert a stable 70% width ratio against the messages container.",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  },
];

// ─── Live-progress fixture (CFB-2.3) ─────────────────────────────────────────
// When ADMIN_E2E_CHAT_PENDING=1, the mock thread's last message is an
// UNREPLIED user message whose progressSeq stays frozen — so the server
// renders the live status bubble and the client ticker + stall state can be
// asserted by chat-progress.e2e.ts without any real agent. createdAt is
// computed at boot so the elapsed value starts near 0 and visibly increments.
const MOCK_CHAT_PENDING_MESSAGES: ChatMessage[] = [
  {
    id: "msg-pending-e2e-1",
    threadId: MOCK_CHAT_THREAD.id,
    role: "user",
    body: "Kick off a long-running task, please.",
    // Anchored at boot so elapsed starts small and climbs across DOM reads.
    createdAt: new Date().toISOString(),
    claimedBy: "agent-e2e-1",
    claimedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
    // progressPhase set so a milestone label renders; progressSeq is FROZEN
    // (never advances across polls) so the stall state trips once the
    // (test-shortened) STALL_WARN_AFTER_MS elapses.
    progressPhase: "reading",
    progressSeq: 1,
    cancelRequestedAt: null,
  },
];

const CHAT_PENDING_MODE = process.env.ADMIN_E2E_CHAT_PENDING === "1";

function chatMessages(): ChatMessage[] {
  return CHAT_PENDING_MODE ? MOCK_CHAT_PENDING_MESSAGES : MOCK_CHAT_MESSAGES;
}

// ─── Paging, search and per-message status fixtures (Feature 7) ─────────────
// Extra threads the paging / status suites open by id. They live beside the
// original fixture thread so the CFB suites see the same page as before:
//   - an MCP-started thread (creator, origin, authored messages and a reply)
//   - a 120-message thread (newest-first load, "load older", retry over 50)
//   - a thread with two unanswered messages (per-message status; replies are
//     posted through POST /__e2e/chat/reply, reset by POST /__e2e/chat/reset)
// and a second agent (BULK_AGENT_ID) with 60 threads for list paging/search.

const BULK_AGENT_ID = "agent-e2e-bulk";
const MCP_THREAD_ID = "thread-e2e-mcp";
const LONG_THREAD_ID = "thread-e2e-long";
const TWO_PENDING_THREAD_ID = "thread-e2e-two-pending";

function e2eMessage(
  threadId: string,
  id: string,
  role: "user" | "assistant",
  body: string,
  createdAt: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id,
    threadId,
    role,
    body,
    createdAt,
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
    ...extra,
  };
}

function minutesAfter(base: string, minutes: number): string {
  return new Date(new Date(base).getTime() + minutes * 60_000).toISOString();
}

const MCP_THREAD: ChatThread = {
  id: MCP_THREAD_ID,
  agentId: ADMIN_E2E_AGENT.id,
  title: "Release check started over MCP",
  memberId: null,
  createdAt: "2024-02-01T00:00:00.000Z",
  updatedAt: "2024-02-01T00:01:00.000Z",
  lastActivityAt: "2024-02-01T00:01:00.000Z",
  createdByEmail: "assistant-user@example.com",
  origin: "mcp",
};

const MCP_THREAD_MESSAGES: ChatMessage[] = [
  e2eMessage(
    MCP_THREAD_ID,
    "msg-mcp-1",
    "user",
    "Is the release blocked?",
    "2024-02-01T00:00:00.000Z",
    {
      repliedAt: "2024-02-01T00:01:00.000Z",
      authorEmail: "assistant-user@example.com",
      authorName: "Sam Example",
      origin: "mcp",
    },
  ),
  e2eMessage(
    MCP_THREAD_ID,
    "msg-mcp-2",
    "assistant",
    "No, the release is not blocked.",
    "2024-02-01T00:01:00.000Z",
    {
      repliedAt: "2024-02-01T00:01:00.000Z",
      inReplyToMessageId: "msg-mcp-1",
    },
  ),
];

const LONG_THREAD: ChatThread = {
  id: LONG_THREAD_ID,
  agentId: ADMIN_E2E_AGENT.id,
  title: "Long thread",
  memberId: null,
  createdAt: "2024-03-01T00:00:00.000Z",
  updatedAt: "2024-03-01T02:00:00.000Z",
  lastActivityAt: "2024-03-01T02:00:00.000Z",
};

/**
 * 120 messages: 58 answered question/answer pairs, then question A, question
 * B, B's answer and a cancelled reply to A, so the newest reply's Retry must
 * resend A (the nearest user message is B).
 */
function buildLongThreadMessages(): ChatMessage[] {
  const base = LONG_THREAD.createdAt;
  const out: ChatMessage[] = [];
  for (let n = 1; n <= 58; n++) {
    const q = 2 * (n - 1);
    out.push(
      e2eMessage(
        LONG_THREAD_ID,
        `msg-long-${q}`,
        "user",
        `Long thread question ${n}`,
        minutesAfter(base, q),
        { repliedAt: minutesAfter(base, q + 1) },
      ),
      e2eMessage(
        LONG_THREAD_ID,
        `msg-long-${q + 1}`,
        "assistant",
        `Long thread answer ${n}`,
        minutesAfter(base, q + 1),
        {
          repliedAt: minutesAfter(base, q + 1),
          inReplyToMessageId: `msg-long-${q}`,
        },
      ),
    );
  }
  out.push(
    e2eMessage(
      LONG_THREAD_ID,
      "msg-long-116",
      "user",
      "Retry me: question A",
      minutesAfter(base, 116),
      {
        repliedAt: minutesAfter(base, 119),
      },
    ),
    e2eMessage(
      LONG_THREAD_ID,
      "msg-long-117",
      "user",
      "Question B",
      minutesAfter(base, 117),
      {
        repliedAt: minutesAfter(base, 118),
      },
    ),
    e2eMessage(
      LONG_THREAD_ID,
      "msg-long-118",
      "assistant",
      "Answer to B",
      minutesAfter(base, 118),
      {
        repliedAt: minutesAfter(base, 118),
        inReplyToMessageId: "msg-long-117",
      },
    ),
    e2eMessage(
      LONG_THREAD_ID,
      "msg-long-119",
      "assistant",
      "",
      minutesAfter(base, 119),
      {
        repliedAt: minutesAfter(base, 119),
        errorKind: "cancelled",
        inReplyToMessageId: "msg-long-116",
      },
    ),
  );
  return out;
}

const TWO_PENDING_THREAD: ChatThread = {
  id: TWO_PENDING_THREAD_ID,
  agentId: ADMIN_E2E_AGENT.id,
  title: "Two unanswered questions",
  memberId: null,
  createdAt: "2024-04-01T00:00:00.000Z",
  updatedAt: "2024-04-01T00:00:00.000Z",
  lastActivityAt: "2024-04-01T00:00:00.000Z",
};

function buildTwoPendingMessages(): ChatMessage[] {
  const now = Date.now();
  return [
    e2eMessage(
      TWO_PENDING_THREAD_ID,
      "msg-pending-a",
      "user",
      "First unanswered question",
      new Date(now - 2000).toISOString(),
      {
        claimedBy: ADMIN_E2E_AGENT.id,
        progressPhase: "reading",
        progressSeq: 1,
      },
    ),
    e2eMessage(
      TWO_PENDING_THREAD_ID,
      "msg-pending-b",
      "user",
      "Second unanswered question",
      new Date(now - 1000).toISOString(),
    ),
  ];
}

/** 60 threads with distinct activity times, newest is "Bulk thread 01". */
const BULK_THREADS: ChatThread[] = Array.from({ length: 60 }, (_, i) => {
  const n = String(i + 1).padStart(2, "0");
  const at = new Date(Date.UTC(2024, 5, 1) - i * 60_000).toISOString();
  return {
    id: `thread-bulk-${n}`,
    agentId: BULK_AGENT_ID,
    title: `Bulk thread ${n}`,
    memberId: null,
    createdAt: at,
    updatedAt: at,
    lastActivityAt: at,
    createdByEmail: "bulk-owner@example.com",
    origin: "console",
  };
});

let twoPendingMessages = buildTwoPendingMessages();

function threadMessages(threadId: string): ChatMessage[] {
  if (threadId === MCP_THREAD_ID) return MCP_THREAD_MESSAGES;
  if (threadId === LONG_THREAD_ID) return LONG_THREAD_MESSAGES;
  if (threadId === TWO_PENDING_THREAD_ID) return twoPendingMessages;
  if (threadId.startsWith("thread-bulk-")) return [];
  return chatMessages();
}

const LONG_THREAD_MESSAGES = buildLongThreadMessages();

const ALL_THREADS: ChatThread[] = [
  MOCK_CHAT_THREAD,
  MCP_THREAD,
  LONG_THREAD,
  TWO_PENDING_THREAD,
  ...BULK_THREADS,
];

/** Opaque-to-admin index cursors, mirroring the chat service's contract. */
function pageOf<T>(
  rows: T[],
  limit: number,
  start: number,
): { page: T[]; nextCursor: string | null } {
  const page = rows.slice(start, start + limit);
  const end = start + page.length;
  return { page, nextCursor: end < rows.length ? `idx-${end}` : null };
}

function cursorIndex(cursor: string | undefined): number {
  if (!cursor) return 0;
  const n = Number.parseInt(cursor.replace(/^idx-/, ""), 10);
  return Number.isFinite(n) ? n : 0;
}

function buildMockChatClient(): ChatClient {
  return {
    listThreads: async (agentId, opts) => {
      const q = opts?.q?.toLowerCase();
      const rows = ALL_THREADS.filter(
        (t) =>
          (!agentId || t.agentId === agentId) &&
          (!q || (t.title ?? "").toLowerCase().includes(q)),
      ).sort((a, b) =>
        (b.lastActivityAt ?? b.updatedAt).localeCompare(
          a.lastActivityAt ?? a.updatedAt,
        ),
      );
      const limit = opts?.limit ?? 50;
      const { page, nextCursor } = pageOf(
        rows,
        limit,
        cursorIndex(opts?.cursor),
      );
      return {
        threads: page,
        total: rows.length,
        limit,
        offset: 0,
        ...(opts?.order === "activity" ? { nextCursor } : {}),
      };
    },
    getThread: async (id) =>
      ALL_THREADS.find((t) => t.id === id) ?? MOCK_CHAT_THREAD,
    createThread: async () => MOCK_CHAT_THREAD,
    updateThread: async () => MOCK_CHAT_THREAD,
    deleteThread: async () => {},
    listMessages: async (threadId, opts) => {
      const messages = threadMessages(threadId);
      const limit = opts?.limit ?? 50;
      if (opts?.order !== "desc") {
        return {
          messages: messages.slice(0, limit),
          total: messages.length,
          limit,
          offset: 0,
        };
      }
      const newestFirst = [...messages].reverse();
      const { page, nextCursor } = pageOf(
        newestFirst,
        limit,
        cursorIndex(opts.before),
      );
      return {
        messages: page,
        total: messages.length,
        limit,
        offset: 0,
        nextCursor,
      };
    },
    createMessage: async () => chatMessages()[0],
    getThreadStats: async (threadId) => {
      const messages = threadMessages(threadId);
      return {
        messageCount: messages.length,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCostUsd: 0,
      };
    },
  };
}

/**
 * Test-only controls for the two-unanswered-messages thread: reset it, or
 * answer one of its messages (sets repliedAt and appends the linked reply).
 */
function mountChatControls(app: Hono): void {
  app.post("/__e2e/chat/reset", (c) => {
    twoPendingMessages = buildTwoPendingMessages();
    return c.json({ ok: true });
  });
  app.post("/__e2e/chat/reply", async (c) => {
    const { messageId, body } = await c.req.json<{
      messageId: string;
      body: string;
    }>();
    const now = new Date().toISOString();
    const target = twoPendingMessages.find((m) => m.id === messageId);
    if (!target) return c.json({ ok: false }, 404);
    twoPendingMessages = [
      ...twoPendingMessages.map((m) =>
        m.id === messageId ? { ...m, repliedAt: now } : m,
      ),
      e2eMessage(
        TWO_PENDING_THREAD_ID,
        `reply-${messageId}`,
        "assistant",
        body,
        now,
        {
          repliedAt: now,
          inReplyToMessageId: messageId,
        },
      ),
    ];
    return c.json({ ok: true });
  });
}

// ─── Degraded-mode switch (CFB-2.3) ──────────────────────────────────────────
// When ADMIN_E2E_CHAT_CLIENT_ABSENT=1, buildTestApp() omits chatClient
// entirely — mirroring production when SHIPWRIGHT_CHAT_SERVICE_URL /
// SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN are unset — so the /admin/chat* routes
// fall back to the degraded alert instead of the real chat UI. This proves
// chatClient is a genuine injection point and that the other chat e2e suites
// are exercising the real UI, not a silently-degraded fallback.
const CHAT_CLIENT_ABSENT = process.env.ADMIN_E2E_CHAT_CLIENT_ABSENT === "1";

// ─── Settings-shell fixtures (SGL-2.4) ───────────────────────────────────────
// When ADMIN_E2E_SETTINGS=1 the server wires the optional services that turn on
// the /admin/settings sidebar: GitHub Enterprise, Templates (Platform) and
// Account/Accounts (self-serve). Off by default so other suites are unchanged.
const SETTINGS_MODE = process.env.ADMIN_E2E_SETTINGS === "1";

const MOCK_ACCOUNT = {
  id: "acct-e2e-1",
  name: "E2E Account",
  status: "active",
  maxAgents: 5,
  plan: null,
  trialExpiresAt: null,
  trialExpiryWarnedAt: null,
  createdAt: new Date("2024-01-01"),
  updatedAt: new Date("2024-01-01"),
};

function buildSettingsDeps(): Partial<AdminUIDeps> {
  const members = [
    {
      id: "am-e2e-1",
      accountId: MOCK_ACCOUNT.id,
      email: "admin@example.com",
      role: "owner",
      createdAt: new Date("2024-01-01"),
    },
  ];
  const counts = { ...MOCK_ACCOUNT, agentCount: 1, memberCount: 1 };
  return {
    selfServe: {
      enabled: true,
      defaultMaxAgents: 5,
      contactEmail: "contact@example.com",
    },
    templateService: {
      list: async () => [],
      replace: async () => {
        throw new Error("not used in e2e tests");
      },
      putItem: async () => {
        throw new Error("not used in e2e tests");
      },
      deleteItem: async () => {
        throw new Error("not used in e2e tests");
      },
      delete: async () => {
        throw new Error("not used in e2e tests");
      },
    } as unknown as AdminUIDeps["templateService"],
    githubEnterpriseApi: async (path: string) =>
      path === "/github-enterprise/apps"
        ? Response.json({ configured: false, installer: null, lookup: null })
        : Response.json({}, { status: 404 }),
    accountServices: {
      accounts: {
        getByMemberEmail: async () => MOCK_ACCOUNT,
        update: async () => MOCK_ACCOUNT,
        countAgents: async () => 1,
        listWithCounts: async () => [counts],
        getWithCounts: async () => counts,
        listAgents: async () => [],
      },
      members: {
        listByAccount: async () => members,
        getByEmail: async () => members[0],
        add: async () => members[0],
        remove: async () => {},
        promote: async () => {},
        demote: async () => {},
      },
      invites: {
        create: async () => ({}),
        listPending: async () => [],
        revoke: async () => {},
      },
      lifecycle: { update: async () => MOCK_ACCOUNT },
    } as unknown as AdminUIDeps["accountServices"],
  };
}

// ─── Account owner fixtures (+ New agent button) ─────────────────────────────
// When ADMIN_E2E_OWNERS=1 two account owners can sign in: one whose account is
// below its agent limit and one at it. They own the mock agent, so the Agents
// list shows it, and the account services report each account's agent count.
const OWNERS_MODE = process.env.ADMIN_E2E_OWNERS === "1";
const OWNER_ACCOUNTS: Record<
  string,
  { id: string; agentCount: number; email: string }
> = {
  "owner-below@example.com": {
    id: "acct-e2e-below",
    agentCount: 1,
    email: "owner-below@example.com",
  },
  "owner-limit@example.com": {
    id: "acct-e2e-limit",
    agentCount: 5,
    email: "owner-limit@example.com",
  },
};

function buildOwnerDeps(): Partial<AdminUIDeps> {
  const byAccount = (id: string) =>
    Object.values(OWNER_ACCOUNTS).find((a) => a.id === id);
  const counts = (id: string) => ({
    ...MOCK_ACCOUNT,
    id,
    maxAgents: 5,
    agentCount: byAccount(id)?.agentCount ?? 0,
    memberCount: 1,
  });
  return {
    callerScopeResolver: async (email: string) => {
      const owner = OWNER_ACCOUNTS[email];
      return owner
        ? {
            kind: "scoped",
            accountId: owner.id,
            agentIds: [ADMIN_E2E_AGENT.id],
            role: "owner",
          }
        : { kind: "scoped", accountId: null, agentIds: [] };
    },
    accountServices: {
      accounts: {
        getByMemberEmail: async (email: string) => {
          const owner = OWNER_ACCOUNTS[email];
          return owner ? counts(owner.id) : null;
        },
        update: async () => MOCK_ACCOUNT,
        countAgents: async (id: string) => byAccount(id)?.agentCount ?? 0,
        listWithCounts: async () =>
          Object.values(OWNER_ACCOUNTS).map((a) => counts(a.id)),
        getWithCounts: async (id: string) => counts(id),
        listAgents: async () => [],
      },
      members: {
        listByAccount: async () => [],
        getByEmail: async (email: string) => {
          const owner = OWNER_ACCOUNTS[email];
          return owner
            ? {
                id: `am-${owner.id}`,
                accountId: owner.id,
                email,
                role: "owner",
                createdAt: new Date("2024-01-01"),
              }
            : null;
        },
        add: async () => ({}),
        remove: async () => {},
        promote: async () => {},
        demote: async () => {},
      },
    } as unknown as AdminUIDeps["accountServices"],
  };
}

// ─── Mock deps factory ────────────────────────────────────────────────────────

function buildMockDeps(chatClient: ChatClient | undefined): AdminUIDeps {
  return {
    prisma: {
      agent: {
        findMany: async () => [
          {
            id: ADMIN_E2E_AGENT.id,
            name: ADMIN_E2E_AGENT.name,
            slackId: ADMIN_E2E_AGENT.slackId,
            createdAt: new Date("2024-01-01"),
          },
        ],
        findUnique: async () => ({
          id: ADMIN_E2E_AGENT.id,
          name: ADMIN_E2E_AGENT.name,
          slackId: ADMIN_E2E_AGENT.slackId,
          selfHosted: false,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          repos: [],
        }),
        create: async () => ({
          id: ADMIN_E2E_AGENT.id,
          name: ADMIN_E2E_AGENT.name,
          slackId: ADMIN_E2E_AGENT.slackId,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          repos: [],
        }),
      },
      agentPlugin: {
        findMany: async () => [],
      },
      // Referenced by the agent detail page's admin-only member list and by
      // assertAgentAccess's non-admin membership check. Sessions minted for
      // these e2e tests explicitly set `isAdmin: true`,
      // so the render path deliberately takes the admin branch
      // (prisma.agentMember.findMany), never the non-admin findUnique branch.
      // No members fixture exists, so both resolve to empty/not-found. A
      // non-admin session case isn't exercised here — that's an intentional
      // test-coverage gap, not a fixture bug.
      agentMember: {
        findMany: async () => [],
        findUnique: async () => null,
        create: async () => {
          throw new Error("not used in e2e tests");
        },
        deleteMany: async () => ({ count: 0 }),
      },
    },
    agentEnvService: {
      getByAgentId: async () => ({
        SLACK_BOT_TOKEN: "xoxb-secret-value",
        OPENAI_API_KEY: "sk-secret-value",
      }),
      upsert: async () => {},
      patch: async () => {},
      deleteKey: async () => {},
      getConfigBundle: async () => null,
    },
    agentCronJobService: {
      list: async () => [MOCK_CRON],
      // Mirrors AgentCronJobService.listWithRunSummary: same rows as list(),
      // plus a per-cron lastRun summary (null = "never run") and a
      // runCountToday count. MOCK_CRON has never run, so both are the
      // "no runs yet" defaults — the agent detail page renders that as
      // "never" in the cron table, which doesn't affect the schedule/prompt
      // assertions the existing e2e tests make.
      listWithRunSummary: async () => [
        { ...MOCK_CRON, lastRun: null, runCountToday: 0 },
      ],
      get: async () => MOCK_CRON,
      create: async () => MOCK_CRON,
      update: async () => MOCK_CRON,
      setEnabled: async () => MOCK_CRON,
      delete: async () => {},
      reconcileSystemCrons: async () => ({
        created: 0,
        updated: 0,
        deleted: 0,
      }),
    },
    agentToolService: {
      list: async () => [MOCK_TOOL],
      add: async () => MOCK_TOOL,
      toggle: async () => MOCK_TOOL,
      remove: async () => {},
    },
    agentTokenService: {
      listForAgent: async () => [MOCK_TOKEN],
      create: async () => ({
        token: MOCK_TOKEN,
        rawToken: "sw_e2erawtokenvalue",
      }),
      revoke: async () => MOCK_TOKEN,
    },
    agentPluginService: {
      list: async () => [...pluginRows],
      add: async (agentId: string, name: string) => {
        const existing = pluginRows.find((p) => p.name === name);
        if (existing) return existing;
        const row = {
          id: `pl-e2e-${pluginRows.length + 1}-${name}`,
          agentId,
          name,
          version: null,
          enabled: true,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        };
        pluginRows.push(row);
        return row;
      },
      remove: async (_agentId: string, pluginId: string) => {
        const i = pluginRows.findIndex((p) => p.id === pluginId);
        if (i >= 0) pluginRows.splice(i, 1);
      },
    },
    agentMcpServerService: {
      list: async () => [...mcpServerRows],
      create: async (agentId, input) => {
        const v = validateMcpServerInput(input);
        const row: AgentMcpServerView = {
          id: `mcp-e2e-${mcpServerRows.length + 1}-${v.name}`,
          agentId,
          name: v.name,
          transport: v.transport,
          command: v.command,
          args: v.args,
          url: v.url,
          toolAllowlist: v.toolAllowlist,
          enabled: v.enabled,
          credentialKeys: Object.keys(v.credentials),
          authorizedBy: null,
          identityLabel: v.identityLabel,
          // A server named "reported" stands in for one the proxy has reported.
          backendStatus:
            v.name === "reported"
              ? {
                  state: "connected",
                  tools: ["search_docs", "get_page", "delete_page"],
                  reportedAt: new Date(),
                }
              : null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        mcpServerRows.push(row);
        return row;
      },
      update: async (_agentId, id, input) => {
        const row = mcpServerRows.find((m) => m.id === id);
        if (!row) throw new Error("MCP server not found");
        if (input.enabled !== undefined) row.enabled = input.enabled;
        if (input.identityLabel !== undefined) {
          row.identityLabel = input.identityLabel;
        }
        if (input.toolAllowlist !== undefined) {
          row.toolAllowlist = input.toolAllowlist;
        }
        return row;
      },
      delete: async (_agentId, id) => {
        const i = mcpServerRows.findIndex((m) => m.id === id);
        if (i >= 0) mcpServerRows.splice(i, 1);
        return i >= 0;
      },
    },
    agentMarketplaceService: {
      list: async () => [...marketplaceRows],
      upsert: async (
        agentId: string,
        input: { name: string; source: string; ref?: string | null },
      ) => {
        const existing = marketplaceRows.find((m) => m.name === input.name);
        if (existing) {
          existing.source = input.source;
          existing.ref = input.ref ?? null;
          return existing;
        }
        const row = {
          id: `mk-e2e-${marketplaceRows.length + 1}-${input.name}`,
          agentId,
          name: input.name,
          source: input.source,
          ref: input.ref ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        marketplaceRows.push(row);
        return row;
      },
      remove: async (_agentId: string, marketplaceId: string) => {
        const i = marketplaceRows.findIndex((m) => m.id === marketplaceId);
        if (i >= 0) marketplaceRows.splice(i, 1);
      },
    },
    agentMemberService: {
      listByEmail: async () => [],
      exists: async () => false,
      add: async (agentId: string, email: string) => ({
        id: "m1",
        agentId,
        email,
      }),
      remove: async () => {},
      listByAgentId: async () => [],
    },
    agentService: {
      listAll: async () => [
        {
          id: ADMIN_E2E_AGENT.id,
          name: ADMIN_E2E_AGENT.name,
          slackId: ADMIN_E2E_AGENT.slackId,
          selfHosted: false,
          specialty: "specialist",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        },
      ],
      listByIds: async () => [],
      searchByName: async () => [],
      listOptions: async () => [
        { id: ADMIN_E2E_AGENT.id, name: ADMIN_E2E_AGENT.name },
      ],
      create: async (input: { name: string; specialty?: string }) => ({
        id: ADMIN_E2E_AGENT.id,
        name: input.name ?? ADMIN_E2E_AGENT.name,
        slackId: ADMIN_E2E_AGENT.slackId,
        selfHosted: false,
        specialty: input.specialty ?? "specialist",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      }),
      // Every agent needs an account: expose the single mock account to the
      // platform-admin create path inside the transaction.
      runTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          account: { findMany: async () => [{ id: MOCK_ACCOUNT.id }] },
          $queryRaw: async () => [{ status: "active", maxAgents: 5 }],
        }),
      delete: async () => {},
      getDetail: async () => ({
        id: ADMIN_E2E_AGENT.id,
        name: ADMIN_E2E_AGENT.name,
        slackId: ADMIN_E2E_AGENT.slackId,
        selfHosted: false,
        specialty: "specialist",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        repos: [],
        reviewAuthorAllowlist: [],
        missingRequiredEnv: [],
        bakedMarketplaces: ["baked-e2e"],
      }),
      updateFields: async () => ({
        id: ADMIN_E2E_AGENT.id,
        name: ADMIN_E2E_AGENT.name,
        slackId: ADMIN_E2E_AGENT.slackId,
        selfHosted: false,
        specialty: "specialist",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        repos: [],
        reviewAuthorAllowlist: [],
        missingRequiredEnv: [],
      }),
    },
    provisioner: {
      canProvision: false,
      provision: async () => ({
        resourceName: "r",
        secretName: "s",
        deploymentName: "d",
      }),
      deprovision: async () => {},
      reconcile: async () => ({
        recreated: [],
        updated: [],
        orphans: [],
        failed: [],
      }),
    },
    sessionSecret: ADMIN_E2E_SESSION_SECRET,
    googleClientId: "e2e-google-client-id",
    googleClientSecret: "e2e-google-client-secret",
    adminAllowedEmails: ["admin@example.com"],
    googleClient: {
      exchangeCode: () => Promise.reject(new Error("not used in e2e tests")),
      getUserInfo: () => Promise.reject(new Error("not used in e2e tests")),
    },
    slackClient: {
      createAppManifest: async () => ({
        appId: "A_E2E_TEST",
        oauthRedirectUrl: "https://slack.com/oauth/authorize?client_id=e2e",
      }),
    },
    appBaseUrl: `http://localhost:${ADMIN_E2E_PORT}`,
    chatClient,
    ...(SETTINGS_MODE ? buildSettingsDeps() : {}),
    ...(OWNERS_MODE ? buildOwnerDeps() : {}),
  };
}

// ─── Fake MCP OAuth (mcp-oauth 1.3) ───────────────────────────────────────────
// An in-process authorization server plus in-memory connection storage, wired
// into the real McpOAuthConnectService through its injectable flow core, so the
// browser walks probe -> Connect -> provider -> callback with no network.

const FAKE_AS_ISSUER_PATH = "/fake-as";
const FAKE_CODE = "fake-auth-code";

function listenPort(): number {
  return Number.parseInt(
    process.env.ADMIN_E2E_PORT ?? String(ADMIN_E2E_PORT),
    10,
  );
}

function fakeMetadata(): AuthorizationServerMetadata {
  const issuer = `http://localhost:${listenPort()}${FAKE_AS_ISSUER_PATH}`;
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    authorization_response_iss_parameter_supported: true,
  };
}

/** PKCE challenges the fake server saw, by state, to check the verifier. */
const fakeChallenges = new Map<string, string>();

function buildFakeFlow(): McpOAuthFlowCore {
  return {
    ...defaultMcpOAuthFlowCore,
    discoverOAuth: async (url: string) => {
      if (url.includes("/open-mcp")) {
        throw new McpOAuthError("not_protected", "server is not protected");
      }
      if (url.includes("/header-mcp")) {
        throw new McpOAuthError("discovery_failed", "no OAuth metadata");
      }
      const metadata = fakeMetadata();
      return {
        resource: url,
        issuer: metadata.issuer,
        metadata,
        scopes: ["files:read"],
        resourceMetadataUrl: null,
      };
    },
    fetchAuthorizationServerMetadata: async () => fakeMetadata(),
    exchangeAuthorizationCode: async (input) => {
      const challenge = [...fakeChallenges.values()].find(
        (c) =>
          c ===
          createHash("sha256").update(input.codeVerifier).digest("base64url"),
      );
      if (input.code !== FAKE_CODE || !challenge) {
        throw new McpOAuthError("token_request_failed", "token request failed");
      }
      return {
        accessToken: "e2e-access-token",
        refreshToken: "e2e-refresh-token",
        expiresAt: new Date(Date.now() + 3600_000),
        scopes: input.requestedScopes ?? [],
      };
    },
    revokeToken: async () => {},
  };
}

type FakeOAuthStore = ConstructorParameters<
  typeof McpOAuthConnectService
>[0]["store"] & {
  getConnection: (serverId: string) => Promise<{ status: string } | null>;
};

function buildFakeOAuthStore(): FakeOAuthStore {
  const connections = new Map<string, Record<string, unknown>>();
  const requests = new Map<string, Record<string, unknown>>();
  return {
    saveConnection: async (serverId, input) => {
      connections.set(serverId, {
        ...input,
        serverId,
        clientSecret: input.clientSecret ?? null,
        accessToken: null,
        refreshToken: null,
        status: "pending",
      });
      return {} as never;
    },
    saveTokens: async (serverId, tokens) => {
      const cur = connections.get(serverId) ?? {};
      connections.set(serverId, {
        ...cur,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        status: "connected",
      });
      return { scopes: tokens.scopes, expiresAt: tokens.expiresAt } as never;
    },
    getConnectionSecrets: async (serverId) =>
      (connections.get(serverId) as never) ?? null,
    getConnection: async (serverId) =>
      (connections.get(serverId) as { status: string } | undefined) ?? null,
    deleteConnection: async (serverId) => connections.delete(serverId),
    createRequest: async (input) => {
      requests.set(input.state, { ...input });
      return {
        id: `req-${requests.size}`,
        expiresAt: new Date(Date.now() + 600_000),
      };
    },
    consumeRequest: async (state, serverId) => {
      const r = requests.get(state);
      requests.delete(state);
      if (!r || r.serverId !== serverId)
        return { ok: false, reason: "unknown" };
      return {
        ok: true,
        request: {
          id: "req",
          serverId,
          codeVerifier: r.codeVerifier,
          expectedIssuer: r.expectedIssuer,
          issRequired: r.issRequired,
          redirectUri: r.redirectUri,
          createdBy: (r.createdBy as string | null) ?? null,
          expiresAt: new Date(Date.now() + 600_000),
          connection: r.connection,
        },
      } as never;
    },
    setAuthType: async () => {},
  };
}

function buildMcpOAuthDeps(): Pick<
  AdminUIDeps,
  "mcpOAuthConnectService" | "mcpOAuthStore" | "mcpServerAuthorizer"
> {
  const store = buildFakeOAuthStore();
  const service = new McpOAuthConnectService({
    store,
    servers: { list: async () => [...mcpServerRows] },
    flowDeps: {
      fetch: (() =>
        Promise.reject(
          new Error("no network in e2e"),
        )) as unknown as typeof fetch,
      resolve: async () => [],
      clock: { now: () => new Date() } as never,
      random: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
    },
    appBaseUrl: `http://localhost:${listenPort()}`,
    callbackBasePath: "/admin/agents",
    flow: buildFakeFlow(),
  });
  return {
    mcpOAuthConnectService: service,
    mcpOAuthStore: store as unknown as AdminUIDeps["mcpOAuthStore"],
    mcpServerAuthorizer: {
      markAuthorized: async (_agentId: string, id: string, by: string) => {
        const row = mcpServerRows.find((m) => m.id === id);
        if (row) row.authorizedBy = by;
      },
    },
  };
}

/** The fake provider: approves immediately and redirects back with a code. */
function mountFakeAuthorizationServer(app: Hono): void {
  app.get(`${FAKE_AS_ISSUER_PATH}/authorize`, (c) => {
    const q = c.req.query();
    const redirect = q.redirect_uri;
    if (!redirect || !q.state || !q.code_challenge) {
      return c.text("bad authorize request", 400);
    }
    fakeChallenges.set(q.state, q.code_challenge);
    const back = new URL(redirect);
    back.searchParams.set("code", FAKE_CODE);
    back.searchParams.set("state", q.state);
    back.searchParams.set("iss", fakeMetadata().issuer);
    return c.redirect(back.href, 302);
  });
}

// ─── Build app ────────────────────────────────────────────────────────────────

function buildTestApp(): Hono {
  const app = new Hono();

  // Health check
  app.get("/health", (c) => c.text("ok"));

  // Mount the admin UI
  const chatClient = CHAT_CLIENT_ABSENT ? undefined : buildMockChatClient();
  mountFakeAuthorizationServer(app);
  mountChatControls(app);
  const adminApp = createAdminUIApp({
    ...buildMockDeps(chatClient),
    ...buildMcpOAuthDeps(),
  });
  app.route("/", adminApp);

  return app;
}

// ─── Entrypoint ───────────────────────────────────────────────────────────────

const port = Number.parseInt(
  process.env.ADMIN_E2E_PORT ?? String(ADMIN_E2E_PORT),
  10,
);

// Re-read secret at runtime in case it was overridden via env
const app = buildTestApp();
Bun.serve({ port, fetch: app.fetch });
console.log(
  `[admin-e2e-server] Test server running on http://localhost:${port}`,
);

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
