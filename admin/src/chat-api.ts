/**
 * admin/src/chat-api.ts
 * Admin chat API: a small JSON API a trusted service (the MCP server) calls on
 * behalf of a named person, under /chat-api (outside /agents/**).
 *
 *   GET   /chat-api/agents                                         agents the person may chat with
 *   GET   /chat-api/agents/:agentId/threads                        threads (activity order, q, activitySince, cursor)
 *   POST  /chat-api/agents/:agentId/threads                        start a thread with its first message
 *   GET   /chat-api/agents/:agentId/threads/:threadId              thread with a page of messages (newest first)
 *   PATCH /chat-api/agents/:agentId/threads/:threadId              rename
 *   POST  /chat-api/agents/:agentId/threads/:threadId/messages     send
 *   GET   /chat-api/agents/:agentId/threads/:threadId/messages/:messageId             one message's state
 *   POST  /chat-api/agents/:agentId/threads/:threadId/messages/:messageId/cancel      cancel a running reply
 *   GET   /chat-api/agents/:agentId/threads/:threadId/messages/:messageId/attachment  an assistant attachment
 * There is no delete route.
 *
 * Auth: only a `chat`-scoped admin key (api-auth.ts CHAT_SCOPE). Every other
 * credential (all-access key, agent keys and tokens, platform keys, sessions)
 * gets 403, no credential 401. Each request names the acting person in the
 * X-Chat-Person-Email header; their role is resolved from the admin's own
 * data on every request (chat-access.ts), never from anything the caller
 * sends, so a removed member is refused on their next request. An unknown
 * person gets 403; "no such agent" and "no access to this agent" give the
 * same 404. Ask threads are listed and readable but every mutation on them is
 * refused. Sends and starts are rate-limited per person, counted from stored
 * messages by author (429 with a retry time). Every mutating call stages an
 * audit detail naming the person and the origin (mcp).
 */

import { createRoute, OpenAPIHono, type z } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { IsAdminSession } from "./admin-session.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import type { AgentOption } from "./agents.ts";
import {
  type AdminApiKey,
  type AdminAuthEnv,
  CHAT_API_PREFIX,
  createAdminAuthFactory,
  isChatCaller,
} from "./api-auth.ts";
import { validateAttachment } from "./attachment-validation.ts";
import { auditDetail, auditTarget } from "./audit-middleware.ts";
import { createChatAccess } from "./chat-access.ts";
import {
  type ChatApiMessage,
  consoleThreadLink,
  deriveMessageState,
  findReply,
  newestUserMessage,
  toChatApiMessage,
} from "./chat-api-state.ts";
import {
  ChatApiAgentListSchema,
  ChatApiAgentParamsSchema,
  ChatApiErrorSchema,
  ChatApiMessageParamsSchema,
  ChatApiMessageResponseSchema,
  ChatApiPersonHeadersSchema,
  ChatApiRateLimitedSchema,
  ChatApiRenameBodySchema,
  ChatApiSendBodySchema,
  ChatApiStartBodySchema,
  ChatApiStartResponseSchema,
  ChatApiThreadListQuerySchema,
  ChatApiThreadListSchema,
  ChatApiThreadPageQuerySchema,
  ChatApiThreadPageSchema,
  ChatApiThreadParamsSchema,
  ChatApiThreadResponseSchema,
} from "./chat-api-schemas.ts";
import type { CallerScope, CallerScopeResolver } from "./caller-scope.ts";
import { scopeIncludesAgent } from "./caller-scope.ts";
import {
  ChatConflictError,
  type ChatClient,
  type ChatMessage,
  type ChatMessageAttachment,
  type ChatThread,
  MessageTooLongError,
} from "./http-chat-client.ts";

// ─── Config ───────────────────────────────────────────────────────────────────

export const DEFAULT_CHAT_SENDS_PER_MINUTE: number = 30;
export const CHAT_SENDS_PER_MINUTE_ENV: string =
  "SHIPWRIGHT_ADMIN_CHAT_SENDS_PER_MINUTE";
export const CHAT_TITLE_MAX_CHARS: number = 80;
/** Origin recorded on everything written through this API. */
export const CHAT_API_ORIGIN: string = "mcp";

export interface ChatApiConfig {
  sendsPerMinute: number;
  /** SHIPWRIGHT_ADMIN_APP_BASE_URL; links are omitted when unset. */
  publicBaseUrl?: string;
}

/**
 * Reads SHIPWRIGHT_ADMIN_CHAT_SENDS_PER_MINUTE (a positive integer; anything
 * else falls back to the default 30) and the public base URL.
 */
export function parseChatApiConfig(
  env: Record<string, string | undefined>,
): ChatApiConfig {
  const raw = env.SHIPWRIGHT_ADMIN_CHAT_SENDS_PER_MINUTE?.trim();
  const n = raw && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  const base = env.SHIPWRIGHT_ADMIN_APP_BASE_URL?.trim();
  return {
    sendsPerMinute:
      Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_CHAT_SENDS_PER_MINUTE,
    ...(base ? { publicBaseUrl: base } : {}),
  };
}

// ─── Deps ─────────────────────────────────────────────────────────────────────

export interface ChatApiAgentRecord {
  id: string;
  name: string;
  accountId?: string | null;
}

/** Agent directory reads the chat API needs. */
export interface ChatApiAgentLookup {
  listOptions(): Promise<AgentOption[]>;
  getDetail(id: string): Promise<ChatApiAgentRecord | null>;
}

export interface ChatApiDeps {
  /** Absent (chat service not configured): every route answers 503. */
  chatClient?: ChatClient;
  agents: ChatApiAgentLookup;
  callerScopeResolver: CallerScopeResolver;
  /** Whether an email is a platform admin (SHIPWRIGHT_ADMIN_ALLOWED_EMAILS). */
  isAdminEmail(email: string): boolean;
  /** Account status ("suspended", "trial_expired", ...); absent: never blocked. */
  getAccountStatus?(accountId: string): Promise<string | null>;
  config?: ChatApiConfig;
  /** Injected clock; defaults to the system time. */
  now?: () => Date;
  sessionSecret: string;
  adminApiKeys?: Map<string, AdminApiKey>;
  isAdminSession?: IsAdminSession;
  agentTokenService: Pick<AgentTokenService, "validate">;
}

// ─── Errors ───────────────────────────────────────────────────────────────────

class ChatApiError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 429 | 502 | 503,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const AGENT_NOT_FOUND = "Agent not found";
const THREAD_NOT_FOUND = "Thread not found";
const MESSAGE_NOT_FOUND = "Message not found";
const ASK_READ_ONLY =
  "Ask threads are read-only through the chat API: they cannot be sent into, renamed or cancelled";
const TITLE_RULE = `title is required: 1 to ${CHAT_TITLE_MAX_CHARS} characters after trimming`;
const MAX_PAGE = 50;
const THREAD_STATE_WINDOW = 20;

// ─── Route definitions ────────────────────────────────────────────────────────

const jsonError = {
  content: { "application/json": { schema: ChatApiErrorSchema } },
};

const commonErrors = {
  400: { description: "Bad request (the rule is stated)", ...jsonError },
  401: { description: "No credentials", ...jsonError },
  403: {
    description:
      "Not the chat key, or an unknown person, or sending is blocked for the agent's account",
    ...jsonError,
  },
  404: {
    description:
      "No such agent, or no access to it (same answer); or no such thread/message on it",
    ...jsonError,
  },
  503: { description: "Chat service not configured", ...jsonError },
};

const sendErrors = {
  ...commonErrors,
  409: {
    description: "clientRequestId already used for another thread",
    ...jsonError,
  },
  413: {
    description: "Message or file too large (the chat service's answer)",
    ...jsonError,
  },
  415: { description: "File type not allowed", ...jsonError },
  429: {
    description: "Too many messages from this person; retry later",
    content: { "application/json": { schema: ChatApiRateLimitedSchema } },
  },
};

const security = [{ bearerAuth: [] }];
const tags = ["chat-api"];

const listAgentsRoute = createRoute({
  method: "get",
  path: `${CHAT_API_PREFIX}/agents`,
  tags,
  security,
  summary: "Agents the person may chat with",
  description:
    "Chat key only. Lists every agent the person named in X-Chat-Person-Email may chat with (platform admin: all agents; account owner: their account's agents and memberships; member: their memberships), each with whether sending is allowed and, when not, why (suspended or trial-expired account).",
  request: { headers: ChatApiPersonHeadersSchema },
  responses: {
    200: {
      description: "Agents",
      content: { "application/json": { schema: ChatApiAgentListSchema } },
    },
    ...commonErrors,
  },
});

const listThreadsRoute = createRoute({
  method: "get",
  path: `${CHAT_API_PREFIX}/agents/:agentId/threads`,
  tags,
  security,
  summary: "List an agent's threads",
  description:
    "Ordered by last activity, newest first. `q` matches titles (case-insensitive), `activitySince` keeps threads active at or after an ISO time, `cursor` is the previous page's nextCursor, `limit` defaults to 20 (max 50). Each thread carries its state (the state of its newest user message), creator, origin, kind (ask threads are flagged) and the console link when configured.",
  request: {
    headers: ChatApiPersonHeadersSchema,
    params: ChatApiAgentParamsSchema,
    query: ChatApiThreadListQuerySchema,
  },
  responses: {
    200: {
      description: "Threads",
      content: { "application/json": { schema: ChatApiThreadListSchema } },
    },
    ...commonErrors,
  },
});

const startThreadRoute = createRoute({
  method: "post",
  path: `${CHAT_API_PREFIX}/agents/:agentId/threads`,
  tags,
  security,
  summary: "Start a thread with its first message",
  description: `One atomic chat-service call: the thread and its first user message both exist or neither does. \`title\` is required (1 to ${CHAT_TITLE_MAX_CHARS} characters after trimming); \`text\` is required unless a \`file\` is sent. \`kind\` may only be "chat": ask threads cannot be started (400). \`clientRequestId\` makes the call idempotent for the person (a repeat returns 200 with the original thread and message). Refused with 403 when sending is blocked for the agent's account, 429 over the person's send rate limit.`,
  request: {
    headers: ChatApiPersonHeadersSchema,
    params: ChatApiAgentParamsSchema,
    body: {
      content: { "application/json": { schema: ChatApiStartBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Repeat of a clientRequestId: the original thread",
      content: { "application/json": { schema: ChatApiStartResponseSchema } },
    },
    201: {
      description: "Started",
      content: { "application/json": { schema: ChatApiStartResponseSchema } },
    },
    ...sendErrors,
  },
});

const getThreadRoute = createRoute({
  method: "get",
  path: `${CHAT_API_PREFIX}/agents/:agentId/threads/:threadId`,
  tags,
  security,
  summary: "Read a thread with a page of messages",
  description:
    "Messages newest first, `limit` default 20 (max 50); pass nextCursor back as `cursor` for older ones. Assistant text has reply markers removed and lists uploaded file names; user messages carry their state. Ask threads are readable.",
  request: {
    headers: ChatApiPersonHeadersSchema,
    params: ChatApiThreadParamsSchema,
    query: ChatApiThreadPageQuerySchema,
  },
  responses: {
    200: {
      description: "Thread and messages",
      content: { "application/json": { schema: ChatApiThreadPageSchema } },
    },
    ...commonErrors,
  },
});

const renameThreadRoute = createRoute({
  method: "patch",
  path: `${CHAT_API_PREFIX}/agents/:agentId/threads/:threadId`,
  tags,
  security,
  summary: "Rename a thread",
  description: `\`title\`: 1 to ${CHAT_TITLE_MAX_CHARS} characters after trimming. Refused (403) for ask threads and when sending is blocked for the agent's account.`,
  request: {
    headers: ChatApiPersonHeadersSchema,
    params: ChatApiThreadParamsSchema,
    body: {
      content: { "application/json": { schema: ChatApiRenameBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Renamed thread",
      content: { "application/json": { schema: ChatApiThreadResponseSchema } },
    },
    ...commonErrors,
  },
});

const sendRoute = createRoute({
  method: "post",
  path: `${CHAT_API_PREFIX}/agents/:agentId/threads/:threadId/messages`,
  tags,
  security,
  summary: "Send a message into a thread",
  description:
    "`text` is required unless a `file` is sent (`name` plus `text` or `contentBase64`, optional `mimeType`). `clientRequestId` makes the send idempotent for the person (a repeat returns 200 with the original message). Refused with 403 for ask threads and when sending is blocked, 429 over the rate limit; the chat service's 413 (message or file too large) is passed through.",
  request: {
    headers: ChatApiPersonHeadersSchema,
    params: ChatApiThreadParamsSchema,
    body: {
      content: { "application/json": { schema: ChatApiSendBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Repeat of a clientRequestId: the original message",
      content: {
        "application/json": { schema: ChatApiMessageResponseSchema },
      },
    },
    201: {
      description: "Sent",
      content: {
        "application/json": { schema: ChatApiMessageResponseSchema },
      },
    },
    ...sendErrors,
  },
});

const getMessageRoute = createRoute({
  method: "get",
  path: `${CHAT_API_PREFIX}/agents/:agentId/threads/:threadId/messages/:messageId`,
  tags,
  security,
  summary: "Read one message's state",
  description:
    "A user message carries its state (queued; working with phase and seconds since the last heartbeat; replied with the reply id; cancelled; stalled; incomplete) and `reply` once answered.",
  request: {
    headers: ChatApiPersonHeadersSchema,
    params: ChatApiMessageParamsSchema,
  },
  responses: {
    200: {
      description: "Message",
      content: {
        "application/json": { schema: ChatApiMessageResponseSchema },
      },
    },
    ...commonErrors,
  },
});

const cancelRoute = createRoute({
  method: "post",
  path: `${CHAT_API_PREFIX}/agents/:agentId/threads/:threadId/messages/:messageId/cancel`,
  tags,
  security,
  summary: "Cancel a running reply",
  description:
    "Asks the agent to stop replying to a user message; it stops on its next heartbeat. 409 when the message is already answered, 400 for an assistant message, 403 for ask threads and when sending is blocked.",
  request: {
    headers: ChatApiPersonHeadersSchema,
    params: ChatApiMessageParamsSchema,
  },
  responses: {
    200: {
      description: "Cancel requested",
      content: {
        "application/json": { schema: ChatApiMessageResponseSchema },
      },
    },
    409: { description: "Already answered", ...jsonError },
    ...commonErrors,
  },
});

const attachmentRoute = createRoute({
  method: "get",
  path: `${CHAT_API_PREFIX}/agents/:agentId/threads/:threadId/messages/:messageId/attachment`,
  tags,
  security,
  summary: "Fetch an assistant attachment",
  description:
    "Assistant messages only: a user message's attachment is refused (403) without touching it, because the chat service deletes those bytes once read and the agent would lose the file. 404 when the message has no attachment.",
  request: {
    headers: ChatApiPersonHeadersSchema,
    params: ChatApiMessageParamsSchema,
  },
  responses: {
    200: {
      description: "Attachment bytes",
      content: {
        "application/octet-stream": {
          schema: { type: "string", format: "binary" },
        },
      },
    },
    ...commonErrors,
  },
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

const MIME_BY_EXTENSION: Record<string, string> = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".log": "text/plain",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

function guessMime(name: string): string {
  const lower = name.toLowerCase();
  const ext = Object.keys(MIME_BY_EXTENSION).find((e) => lower.endsWith(e));
  return ext ? (MIME_BY_EXTENSION[ext] ?? "text/plain") : "text/plain";
}

type ChatFile = z.infer<typeof ChatApiSendBodySchema>["file"];

/** Decode and validate an inline file; undefined when none was sent. */
function readInlineFile(file: ChatFile): ChatMessageAttachment | undefined {
  if (!file) return undefined;
  const name = file.name.trim();
  if (!name) throw new ChatApiError(400, "file.name is required");
  if ((file.text === undefined) === (file.contentBase64 === undefined)) {
    throw new ChatApiError(
      400,
      "file needs exactly one of text or contentBase64",
    );
  }
  const bytes =
    file.text !== undefined
      ? new Uint8Array(Buffer.from(file.text, "utf-8"))
      : new Uint8Array(Buffer.from(file.contentBase64 ?? "", "base64"));
  const mime =
    file.mimeType ?? (file.text !== undefined ? "text/plain" : guessMime(name));
  const check = validateAttachment(name, bytes.byteLength, mime);
  if (!check.ok) throw new ChatApiError(check.status, check.error);
  return { filename: name, size: bytes.byteLength, bytes };
}

/** A required title: 1 to 80 characters after trimming. */
function readTitle(raw: unknown): string {
  const title = typeof raw === "string" ? raw.trim() : "";
  if (!title || title.length > CHAT_TITLE_MAX_CHARS) {
    throw new ChatApiError(400, TITLE_RULE);
  }
  return title;
}

/** The JSON request body; 400 when it is missing or not a JSON object. */
async function readBody<T>(c: Context): Promise<T> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new ChatApiError(400, "request body must be a JSON object");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ChatApiError(400, "request body must be a JSON object");
  }
  return body as T;
}

function readLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new ChatApiError(
      400,
      `limit must be an integer from 1 to ${MAX_PAGE}`,
    );
  }
  return Math.min(n, MAX_PAGE);
}

interface Person {
  email: string;
  name?: string;
  isAdmin: boolean;
  scope: CallerScope;
}

type ChatApiEnv = AdminAuthEnv;
type Ctx = Context<ChatApiEnv>;

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createChatApiApp(deps: ChatApiDeps): OpenAPIHono<ChatApiEnv> {
  const config = deps.config ?? {
    sendsPerMinute: DEFAULT_CHAT_SENDS_PER_MINUTE,
  };
  const now = deps.now ?? (() => new Date());

  const app = new OpenAPIHono<ChatApiEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        const message = result.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join(", ");
        return c.json({ error: message }, 400);
      }
    },
  });

  app.onError((err, c) => {
    if (err instanceof ChatApiError) {
      return c.json({ error: err.message, ...err.extra }, err.status, {
        ...(err.status === 429
          ? { "Retry-After": String(err.extra.retryAfterSeconds ?? 60) }
          : {}),
      });
    }
    if (err instanceof MessageTooLongError) {
      return c.json({ error: err.message }, 413);
    }
    if (err instanceof ChatConflictError) {
      return c.json({ error: err.message }, 409);
    }
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message }, err.status as 400 | 415);
    }
    console.error("[chat-api] chat service request failed:", err);
    return c.json({ error: "Chat service request failed" }, 502);
  });

  // Authenticate, then admit only the chat key.
  const auth = createAdminAuthFactory({
    sessionSecret: deps.sessionSecret,
    agentTokenService: deps.agentTokenService,
    adminApiKeys: deps.adminApiKeys,
    isAdminSession: deps.isAdminSession,
  })();
  const chatKeyOnly: MiddlewareHandler<ChatApiEnv> = async (c, next) => {
    if (!isChatCaller(c)) return c.json({ error: "Forbidden" }, 403);
    await next();
  };
  app.use(`${CHAT_API_PREFIX}/*`, auth, chatKeyOnly);

  function client(): ChatClient {
    if (!deps.chatClient) {
      throw new ChatApiError(503, "Chat service not configured");
    }
    return deps.chatClient;
  }

  /** The acting person, resolved from admin data; stages the audit detail. */
  async function person(c: Ctx): Promise<Person> {
    const email = (c.req.header("x-chat-person-email") ?? "")
      .trim()
      .toLowerCase();
    if (!EMAIL_RE.test(email)) {
      throw new ChatApiError(
        400,
        "X-Chat-Person-Email must name the acting person's email",
      );
    }
    auditDetail(c, { member: email, origin: CHAT_API_ORIGIN });
    const isAdmin = deps.isAdminEmail(email);
    const scope = await deps.callerScopeResolver(email, isAdmin);
    const known =
      isAdmin ||
      (scope.kind === "scoped" &&
        (scope.accountId !== null || scope.agentIds.length > 0));
    if (!known) throw new ChatApiError(403, "Unknown person");
    const name = c.req.header("x-chat-person-name")?.trim().slice(0, 200);
    return { email, isAdmin, scope, ...(name ? { name } : {}) };
  }

  function accessFor(p: Person, threads: Map<string, Promise<ChatThread>>) {
    return createChatAccess({
      // The scope was resolved once for this request.
      callerScopeResolver: async () => p.scope,
      getThreadAgentId: async (threadId) =>
        (await loadThread(threads, threadId)).agentId,
      getAgentAccountId: async (agentId) =>
        (await deps.agents.getDetail(agentId))?.accountId ?? null,
      ...(deps.getAccountStatus
        ? { getAccountStatus: deps.getAccountStatus }
        : {}),
    });
  }

  function loadThread(
    threads: Map<string, Promise<ChatThread>>,
    threadId: string,
  ): Promise<ChatThread> {
    let t = threads.get(threadId);
    if (!t) {
      t = client().getThread(threadId);
      threads.set(threadId, t);
    }
    return t;
  }

  interface AgentContext {
    person: Person;
    agent: ChatApiAgentRecord;
    access: ReturnType<typeof createChatAccess>;
    threads: Map<string, Promise<ChatThread>>;
  }

  /** Person + agent; 404 for a missing agent and for no access alike. */
  async function agentContext(c: Ctx): Promise<AgentContext> {
    const p = await person(c);
    const agentId = c.req.param("agentId") ?? "";
    const threads = new Map<string, Promise<ChatThread>>();
    const access = accessFor(p, threads);
    const agent = agentId ? await deps.agents.getDetail(agentId) : null;
    if (
      !agent ||
      !(await access.maySee({
        email: p.email,
        isAdmin: p.isAdmin,
        agentId: agent.id,
      }))
    ) {
      throw new ChatApiError(404, AGENT_NOT_FOUND);
    }
    return { person: p, agent, access, threads };
  }

  async function threadContext(
    c: Ctx,
  ): Promise<AgentContext & { thread: ChatThread }> {
    const ctx = await agentContext(c);
    const threadId = c.req.param("threadId") ?? "";
    client();
    if (!(await ctx.access.threadBelongsToAgent(ctx.agent.id, threadId))) {
      throw new ChatApiError(404, THREAD_NOT_FOUND);
    }
    const thread = await loadThread(ctx.threads, threadId);
    return { ...ctx, thread };
  }

  async function assertMaySend(ctx: AgentContext): Promise<void> {
    const blocked = await ctx.access.maySend({
      isAdmin: ctx.person.isAdmin,
      agentId: ctx.agent.id,
    });
    if (blocked) throw new ChatApiError(403, blocked);
  }

  function assertNotAsk(thread: ChatThread): void {
    if (thread.kind === "ask") throw new ChatApiError(403, ASK_READ_ONLY);
  }

  /** 429 when the person already sent `sendsPerMinute` messages in the last minute. */
  async function assertWithinRateLimit(p: Person): Promise<void> {
    const limit = config.sendsPerMinute;
    const at = now();
    const list = client().listAuthorSendTimes;
    if (!list) return;
    const times = await list.call(
      client(),
      p.email,
      new Date(at.getTime() - 60_000),
      limit,
    );
    // An older chat service has no send-times route: no limit can be applied.
    if (!times || times.length < limit) return;
    const oldest = Date.parse(times[limit - 1] ?? "");
    const retryAtMs = (Number.isNaN(oldest) ? at.getTime() : oldest) + 60_000;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((retryAtMs - at.getTime()) / 1000),
    );
    throw new ChatApiError(
      429,
      `Too many messages: at most ${limit} per minute`,
      {
        retryAfterSeconds,
        retryAt: new Date(
          at.getTime() + retryAfterSeconds * 1000,
        ).toISOString(),
      },
    );
  }

  function link(agentId: string, threadId: string): { link?: string } {
    const l = consoleThreadLink({
      baseUrl: config.publicBaseUrl,
      agentId,
      threadId,
    });
    return l ? { link: l } : {};
  }

  async function threadState(thread: ChatThread) {
    const page = await client().listMessages(thread.id, {
      order: "desc",
      limit: THREAD_STATE_WINDOW,
    });
    const user = newestUserMessage(page.messages);
    if (!user) return null;
    return deriveMessageState({
      message: user,
      reply: findReply(page.messages, user),
      now: now(),
    });
  }

  function toApiThread(
    thread: ChatThread,
    state: ReturnType<typeof deriveMessageState> | null,
  ) {
    return {
      id: thread.id,
      agentId: thread.agentId,
      title: thread.title,
      kind: thread.kind ?? null,
      createdByEmail: thread.createdByEmail ?? null,
      origin: thread.origin ?? null,
      createdAt: thread.createdAt,
      lastActivityAt: thread.lastActivityAt ?? null,
      state,
      ...link(thread.agentId, thread.id),
    };
  }

  /** Project messages; replies missing from `page` are looked up after the message. */
  async function projectMessages(
    threadId: string,
    page: readonly ChatMessage[],
  ): Promise<ChatApiMessage[]> {
    const context = [...page];
    const list = client().listMessagesAfter;
    for (const m of page) {
      if (m.role !== "user" || !m.repliedAt || findReply(context, m)) continue;
      if (!list) continue;
      context.push(...(await list.call(client(), threadId, m, MAX_PAGE)));
    }
    return page.map((message) =>
      toChatApiMessage({ message, context, now: now() }),
    );
  }

  function authorship(p: Person) {
    return {
      authorEmail: p.email,
      ...(p.name ? { authorName: p.name } : {}),
      origin: "mcp" as const,
    };
  }

  // biome-ignore lint/suspicious/noExplicitAny: routes return several statuses; the schemas document them
  type Handler = (c: Ctx) => Promise<any>;
  function register(route: Parameters<typeof app.openapi>[0], h: Handler) {
    app.openapi(route, h as never);
  }

  // ─── Agents ────────────────────────────────────────────────────────────────
  register(listAgentsRoute, async (c) => {
    const p = await person(c);
    const access = accessFor(p, new Map());
    const all = await deps.agents.listOptions();
    const visible = all.filter((a) => scopeIncludesAgent(p.scope, a.id));
    const agents = await Promise.all(
      visible.map(async (a) => {
        const blocked = await access.maySend({
          isAdmin: p.isAdmin,
          agentId: a.id,
        });
        return {
          id: a.id,
          name: a.name,
          accountId: a.accountId ?? null,
          sendAllowed: blocked === null,
          sendBlockedReason: blocked,
        };
      }),
    );
    return c.json({ agents }, 200);
  });

  // ─── Threads ───────────────────────────────────────────────────────────────
  register(listThreadsRoute, async (c) => {
    const ctx = await agentContext(c);
    const q = c.req.query("q") || undefined;
    const activitySince = c.req.query("activitySince") || undefined;
    if (activitySince && Number.isNaN(Date.parse(activitySince))) {
      throw new ChatApiError(400, "activitySince must be an ISO timestamp");
    }
    const result = await client().listThreads(ctx.agent.id, {
      order: "activity",
      limit: readLimit(c.req.query("limit"), 20),
      ...(q ? { q } : {}),
      ...(activitySince ? { activitySince } : {}),
      ...(c.req.query("cursor") ? { cursor: c.req.query("cursor") } : {}),
    });
    const threads = await Promise.all(
      result.threads.map(async (t) => toApiThread(t, await threadState(t))),
    );
    return c.json({ threads, nextCursor: result.nextCursor ?? null }, 200);
  });

  register(startThreadRoute, async (c) => {
    const ctx = await agentContext(c);
    const body = await readBody<z.infer<typeof ChatApiStartBodySchema>>(c);
    if (body.kind !== undefined && body.kind !== "chat") {
      throw new ChatApiError(
        400,
        'kind must be "chat": ask threads cannot be started through the chat API',
      );
    }
    const title = readTitle(body.title);
    const text = body.text ?? "";
    const file = readInlineFile(body.file);
    if (!text.trim() && !file) {
      throw new ChatApiError(400, "text is required unless a file is sent");
    }
    await assertMaySend(ctx);
    await assertWithinRateLimit(ctx.person);
    const chat = client();
    if (!chat.startThreadAndSend) {
      throw new ChatApiError(
        503,
        "Chat service does not support starting threads",
      );
    }
    const res = await chat.startThreadAndSend({
      agentId: ctx.agent.id,
      title,
      body: text,
      authorship: authorship(ctx.person),
      ...(body.clientRequestId
        ? { clientRequestId: body.clientRequestId }
        : {}),
      ...(file ? { attachment: file } : {}),
    });
    auditTarget(c, { targetId: res.thread.id, agentId: ctx.agent.id });
    const [message] = await projectMessages(res.thread.id, [res.message]);
    return c.json(
      {
        thread: toApiThread(res.thread, message?.state ?? null),
        message,
      },
      res.replayed ? 200 : 201,
    );
  });

  register(getThreadRoute, async (c) => {
    const ctx = await threadContext(c);
    const page = await client().listMessages(ctx.thread.id, {
      order: "desc",
      limit: readLimit(c.req.query("limit"), 20),
      ...(c.req.query("cursor") ? { before: c.req.query("cursor") } : {}),
    });
    const messages = await projectMessages(ctx.thread.id, page.messages);
    const newest = c.req.query("cursor")
      ? await threadState(ctx.thread)
      : (messages.find((m) => m.role === "user")?.state ?? null);
    return c.json(
      {
        thread: toApiThread(ctx.thread, newest),
        messages,
        nextCursor: page.nextCursor ?? null,
      },
      200,
    );
  });

  register(renameThreadRoute, async (c) => {
    const ctx = await threadContext(c);
    const body = await readBody<z.infer<typeof ChatApiRenameBodySchema>>(c);
    const title = readTitle(body.title);
    assertNotAsk(ctx.thread);
    await assertMaySend(ctx);
    const updated = await client().updateThread(ctx.thread.id, { title });
    return c.json(
      { thread: toApiThread(updated, await threadState(updated)) },
      200,
    );
  });

  // ─── Messages ──────────────────────────────────────────────────────────────
  register(sendRoute, async (c) => {
    const ctx = await threadContext(c);
    const body = await readBody<z.infer<typeof ChatApiSendBodySchema>>(c);
    assertNotAsk(ctx.thread);
    const text = body.text ?? "";
    const file = readInlineFile(body.file);
    if (!text.trim() && !file) {
      throw new ChatApiError(400, "text is required unless a file is sent");
    }
    await assertMaySend(ctx);
    await assertWithinRateLimit(ctx.person);
    const chat = client();
    if (!chat.sendUserMessage) {
      throw new ChatApiError(503, "Chat service does not support sending");
    }
    const sent = await chat.sendUserMessage({
      threadId: ctx.thread.id,
      body: text,
      authorship: authorship(ctx.person),
      ...(body.clientRequestId
        ? { clientRequestId: body.clientRequestId }
        : {}),
      ...(file ? { attachment: file } : {}),
    });
    const [message] = await projectMessages(ctx.thread.id, [sent.message]);
    return c.json(
      { message, ...link(ctx.agent.id, ctx.thread.id) },
      sent.replayed ? 200 : 201,
    );
  });

  async function loadMessage(
    threadId: string,
    messageId: string,
  ): Promise<ChatMessage> {
    const chat = client();
    const m = chat.getMessage
      ? await chat.getMessage(threadId, messageId)
      : null;
    if (!m || m.threadId !== threadId) {
      throw new ChatApiError(404, MESSAGE_NOT_FOUND);
    }
    return m;
  }

  async function withReply(threadId: string, m: ChatMessage) {
    const [message] = await projectMessages(threadId, [m]);
    if (!message) throw new ChatApiError(404, MESSAGE_NOT_FOUND);
    const replyId = message.state?.replyId;
    let reply: ChatApiMessage | null = null;
    if (replyId) {
      const r = await client().getMessage?.(threadId, replyId);
      if (r) reply = toChatApiMessage({ message: r, context: [], now: now() });
    }
    return { message, reply };
  }

  register(getMessageRoute, async (c) => {
    const ctx = await threadContext(c);
    const m = await loadMessage(ctx.thread.id, c.req.param("messageId") ?? "");
    const out = await withReply(ctx.thread.id, m);
    return c.json({ ...out, ...link(ctx.agent.id, ctx.thread.id) }, 200);
  });

  register(cancelRoute, async (c) => {
    const ctx = await threadContext(c);
    assertNotAsk(ctx.thread);
    await assertMaySend(ctx);
    const m = await loadMessage(ctx.thread.id, c.req.param("messageId") ?? "");
    if (m.role !== "user") {
      throw new ChatApiError(
        400,
        "Only a user message's reply can be cancelled",
      );
    }
    if (m.repliedAt) throw new ChatApiError(409, "Message is already answered");
    const chat = client();
    if (!chat.cancelMessage) {
      throw new ChatApiError(503, "Chat service does not support cancel");
    }
    const updated = await chat.cancelMessage(ctx.thread.id, m.id);
    if (!updated) throw new ChatApiError(404, MESSAGE_NOT_FOUND);
    const out = await withReply(ctx.thread.id, updated);
    return c.json({ ...out, ...link(ctx.agent.id, ctx.thread.id) }, 200);
  });

  register(attachmentRoute, async (c) => {
    const ctx = await threadContext(c);
    const m = await loadMessage(ctx.thread.id, c.req.param("messageId") ?? "");
    if (m.role !== "assistant") {
      throw new ChatApiError(
        403,
        "Only assistant attachments can be fetched: a person's attachment is deleted once the agent reads it",
      );
    }
    if (!m.attachmentFilename) {
      throw new ChatApiError(404, "Message has no attachment");
    }
    const file = await client().getAttachment(ctx.thread.id, m.id);
    if (!file) throw new ChatApiError(404, "Message has no attachment");
    return c.body(file.bytes.slice(), 200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${file.filename.replace(/["\\\r\n]/g, "")}"`,
      "Content-Length": String(file.bytes.byteLength),
    });
  });

  return app;
}
