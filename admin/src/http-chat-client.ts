/**
 * admin/src/http-chat-client.ts
 * Chat service client for the admin service.
 *
 * Mirrors the HttpChatServiceProvisioningClient pattern for consistency.
 * All methods call the chat service's thread + message API using an admin token.
 */

// ─── Types (inline — no cross-package coupling) ───────────────────────────────

export interface ChatThread {
  id: string;
  agentId: string;
  title: string | null;
  memberId: string | null;
  /**
   * Agent-to-agent ask threads (COS-31.1): `kind: "ask"`, the asking agent's
   * id and the ask depth. Optional so threads from a chat service that
   * predates these columns deserialize cleanly.
   */
  kind?: string | null;
  askFromAgentId?: string | null;
  askDepth?: number | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Time of the newest message. Optional: the chat service only returns it
   * for list calls that use the activity parameters (order/q/activitySince/
   * cursor), and older services never do.
   */
  lastActivityAt?: string | null;
  /**
   * Who started the thread and through which surface ("console" | "mcp").
   * Optional: older chat services do not return them.
   */
  createdByEmail?: string | null;
  origin?: string | null;
  /**
   * When the thread was archived, or null. Optional: older chat services do
   * not return it. Archived threads are left out of lists unless
   * ListThreadsOptions.archived asks for them.
   */
  archivedAt?: string | null;
}

export interface MessageTokens {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface ChatMessage {
  id: string;
  threadId: string;
  role: string;
  body: string;
  createdAt: string;
  claimedBy: string | null;
  claimed?: boolean;
  claimedAt?: string | null;
  heartbeatAt?: string | null;
  repliedAt: string | null;
  tokens: MessageTokens | null;
  costUsd: number | null;
  errorKind?: string | null;
  attachmentFilename: string | null;
  attachmentSize: number | null;
  /**
   * Live-progress columns (added chat-side in CFB-2.2). The agent's heartbeat
   * reports a coarse `progressPhase` (one of lib/progress-phases.ts's closed
   * set, or null before the first phase is reported) and bumps `progressSeq`
   * every time it makes forward progress. `cancelRequestedAt` is set when a
   * cancel has been requested for the in-flight reply. All optional so older
   * fixtures / responses that predate these columns deserialize cleanly.
   */
  progressPhase?: string | null;
  progressSeq?: number;
  cancelRequestedAt?: string | null;
  /**
   * Authorship (user messages) and the reply link (assistant messages).
   * Optional so responses from a chat service that predates the columns
   * deserialize cleanly.
   */
  authorEmail?: string | null;
  authorName?: string | null;
  /** Surface the message came through: "console", "mcp", or null. */
  origin?: string | null;
  /** On an assistant reply: id of the user message it answers. */
  inReplyToMessageId?: string | null;
}

/** Surface a console or MCP write is recorded as coming through. */
export type ChatOrigin = "console" | "mcp";

/** Who wrote a message and the surface it came through (admin-set). */
export interface ChatMessageAuthorship {
  authorEmail?: string;
  authorName?: string;
  origin?: ChatOrigin;
}

export interface ThreadStats {
  messageCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
}

/** Optional file attachment carried alongside a created message. */
type MessageAttachment = ChatMessageAttachment;

export interface ListThreadsResult {
  threads: ChatThread[];
  total: number;
  limit: number;
  offset: number;
  /** Present only when the call used order=activity; null on the last page. */
  nextCursor?: string | null;
}

interface ListMessagesResult {
  messages: ChatMessage[];
  total: number;
  limit: number;
  offset: number;
  /** Present only when order/before/after was used; null when exhausted. */
  nextCursor?: string | null;
}

export interface ListThreadsOptions {
  limit?: number;
  offset?: number;
  /** "activity" sorts by lastActivityAt desc and enables `cursor` paging. */
  order?: "updated" | "activity";
  /** Case-insensitive title substring, matched in the chat service. */
  q?: string;
  /** ISO time; only threads with lastActivityAt at or after it. */
  activitySince?: string;
  /** nextCursor from a previous order=activity page. */
  cursor?: string;
  /**
   * Archived threads: "include" lists them with the rest, "only" lists them
   * alone. Omitted, the chat service leaves them out.
   */
  archived?: "include" | "only";
}

interface ListMessagesOptions {
  limit?: number;
  offset?: number;
  /** Sort direction on createdAt (service default "asc"). */
  order?: "asc" | "desc";
  /** Cursor: only messages strictly older than it. */
  before?: string;
  /** Cursor: only messages strictly newer than it. */
  after?: string;
  /**
   * Return only messages ordered *after* the message with this id. Applied as
   * a read-side filter over the full ordered result (the chat service itself
   * only understands limit/offset), so incremental polls stay cheap without
   * changing the chat service HTTP API.
   */
  since?: string;
}

interface CreateThreadOptions {
  title?: string;
  memberId?: string;
  /** Thread kind; "ask" marks an agent-to-agent ask thread (COS-31.1). */
  kind?: "ask";
  /** Id of the agent that asked (ask threads only). */
  askFromAgentId?: string;
  /** Ask chain depth (ask threads only; admin always sends 1). */
  askDepth?: number;
  /** Email of the person starting the thread. */
  createdByEmail?: string;
  /** Surface the thread is started through. */
  origin?: ChatOrigin;
}

interface UpdateThreadOptions {
  title?: string;
  /**
   * true archives, false unarchives. Archiving a thread with a queued or
   * working message is refused by the chat service (409, thrown as an Error).
   */
  archived?: boolean;
}

/** Input of {@link HttpChatClient.sendUserMessage}. */
export interface SendUserMessageOptions {
  threadId: string;
  body: string;
  authorship?: ChatMessageAuthorship;
  /** Idempotency key (1-200 chars), scoped to the sender by the chat service. */
  clientRequestId?: string;
  attachment?: ChatMessageAttachment;
}

export interface SendUserMessageResult {
  message: ChatMessage;
  /** True when a repeated clientRequestId returned the original (200). */
  replayed: boolean;
}

/** A file sent inline with a message. */
export interface ChatMessageAttachment {
  filename: string;
  size: number;
  bytes: Uint8Array;
}

/** Input of {@link HttpChatClient.startThreadAndSend}. */
export interface StartThreadAndSendOptions {
  agentId: string;
  title?: string;
  body: string;
  authorship?: ChatMessageAuthorship;
  clientRequestId?: string;
  attachment?: ChatMessageAttachment;
}

export interface StartThreadAndSendResult {
  thread: ChatThread;
  message: ChatMessage;
  /** True when a repeated clientRequestId returned the original (200). */
  replayed: boolean;
}

// ─── Interface ────────────────────────────────────────────────────────────────

export interface ChatClient {
  listThreads(
    agentId?: string,
    opts?: ListThreadsOptions,
  ): Promise<ListThreadsResult>;

  getThread(id: string): Promise<ChatThread>;

  createThread(
    agentId: string,
    opts?: CreateThreadOptions,
  ): Promise<ChatThread>;

  updateThread(id: string, data: UpdateThreadOptions): Promise<ChatThread>;

  deleteThread(id: string): Promise<void>;

  listMessages(
    threadId: string,
    opts?: ListMessagesOptions,
  ): Promise<ListMessagesResult>;

  createMessage(
    threadId: string,
    role: string,
    body: string,
    attachment?: MessageAttachment,
    authorship?: ChatMessageAuthorship,
  ): Promise<ChatMessage>;

  getThreadStats(threadId: string): Promise<ThreadStats>;

  /**
   * Fetch a message's attachment bytes + filename, for proxying playback/
   * download back to the browser (VM-3.1) — the browser never holds the
   * chat service's admin bearer token, so it cannot call the chat service's
   * GET /:id/attachment directly. Returns null when the message has no
   * attachment (e.g. a user-authored attachment already cleared by the
   * ephemeral-retention policy — see chat/src/routes/messages.ts).
   */
  getAttachment(
    threadId: string,
    messageId: string,
  ): Promise<{ bytes: Uint8Array; filename: string } | null>;

  /** One message of a thread, or null when it does not exist there. */
  getMessage?(threadId: string, messageId: string): Promise<ChatMessage | null>;

  /**
   * Ask the agent working a message to stop (stamps cancelRequestedAt).
   * Returns the updated message, or null when it does not exist there.
   */
  cancelMessage?(
    threadId: string,
    messageId: string,
  ): Promise<ChatMessage | null>;

  /** Send a user message, optionally idempotent by clientRequestId. */
  sendUserMessage?(
    opts: SendUserMessageOptions,
  ): Promise<SendUserMessageResult>;

  /** Create a thread and its first user message in one chat-service call. */
  startThreadAndSend?(
    opts: StartThreadAndSendOptions,
  ): Promise<StartThreadAndSendResult>;

  /**
   * Creation times (ISO) of one author's user messages since `since`, newest
   * first, at most `limit`. Null when the chat service predates the route.
   */
  listAuthorSendTimes?(
    authorEmail: string,
    since: Date,
    limit: number,
  ): Promise<string[] | null>;

  /**
   * Messages strictly newer than `after`, oldest first (one page of `limit`).
   * Used to find the reply to a message that is not on the page in hand.
   */
  listMessagesAfter?(
    threadId: string,
    after: ChatMessage,
    limit: number,
  ): Promise<ChatMessage[]>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Return only the messages newer than the message whose id is `since`.
 * `order` is the order `messages` is in: "asc" (oldest first, the default) or
 * "desc" (newest first, as a `order: "desc"` list returns them). If `since`
 * isn't found (e.g. it is older than the loaded window), returns the full list
 * so the caller re-syncs rather than silently dropping everything.
 */
export function filterSince(
  messages: ChatMessage[],
  since: string,
  order: "asc" | "desc" = "asc",
): ChatMessage[] {
  const idx = messages.findIndex((m) => m.id === since);
  if (idx === -1) return messages;
  return order === "desc" ? messages.slice(0, idx) : messages.slice(idx + 1);
}

/** Default number of messages in one page of a thread (newest window). */
export const CHAT_MESSAGE_PAGE_SIZE: number = 50;

export interface ListMessagePageOptions {
  /** Page size; defaults to CHAT_MESSAGE_PAGE_SIZE. */
  limit?: number;
  /** olderCursor from a previous page: only messages older than it. */
  before?: string;
}

export interface MessagePage {
  /** The page in chronological order (oldest first). */
  messages: ChatMessage[];
  /** Cursor for the next older page, or null when the first message is loaded. */
  olderCursor: string | null;
}

/**
 * Load the newest page of a thread's messages (or the page before `before`),
 * returned oldest first so it renders top to bottom. A chat service without
 * keyset paging returns no `nextCursor`; its list is already oldest first and
 * is returned as-is with no older cursor.
 */
export async function listMessagePage(
  client: ChatClient,
  threadId: string,
  opts: ListMessagePageOptions = {},
): Promise<MessagePage> {
  const result = await client.listMessages(threadId, {
    order: "desc",
    limit: opts.limit ?? CHAT_MESSAGE_PAGE_SIZE,
    ...(opts.before ? { before: opts.before } : {}),
  });
  if (result.nextCursor === undefined) {
    return { messages: result.messages, olderCursor: null };
  }
  return {
    messages: [...result.messages].reverse(),
    olderCursor: result.nextCursor,
  };
}

/**
 * Project a chat-service message onto the explicit field set the admin's
 * messages.json poll response carries, plus any extras the caller computes
 * (e.g. the server-rendered `bubbleHtml`). Never spread the upstream object:
 * the chat service once leaked its raw `attachmentBytes` column, and passing
 * that through JSON-expanded a few MB of audio into ~36 MB per poll.
 */
export function toPolledMessage<Extra extends Record<string, unknown>>(
  m: ChatMessage,
  extra: Extra,
): ChatMessage & Extra {
  return {
    id: m.id,
    threadId: m.threadId,
    role: m.role,
    body: m.body,
    createdAt: m.createdAt,
    claimedBy: m.claimedBy,
    claimed: m.claimed,
    claimedAt: m.claimedAt,
    heartbeatAt: m.heartbeatAt,
    repliedAt: m.repliedAt,
    tokens: m.tokens,
    costUsd: m.costUsd,
    errorKind: m.errorKind,
    attachmentFilename: m.attachmentFilename,
    attachmentSize: m.attachmentSize,
    progressPhase: m.progressPhase,
    progressSeq: m.progressSeq,
    cancelRequestedAt: m.cancelRequestedAt,
    authorEmail: m.authorEmail,
    authorName: m.authorName,
    origin: m.origin,
    inReplyToMessageId: m.inReplyToMessageId,
    ...extra,
  };
}

// ─── Http implementation ──────────────────────────────────────────────────────

/** Thrown when the chat service refuses a message body over its length cap (413). */
export class MessageTooLongError extends Error {
  constructor(message = "Message is too long to send.") {
    super(message);
    this.name = "MessageTooLongError";
  }
}

/** Thrown when the chat service answers 409 (a client request id reused on another thread). */
export class ChatConflictError extends Error {
  constructor(message = "Conflict") {
    super(message);
    this.name = "ChatConflictError";
  }
}

async function errorDetail(res: Response, fallback: string): Promise<string> {
  try {
    const err = (await res.json()) as { error?: unknown };
    if (typeof err.error === "string" && err.error) return err.error;
  } catch {
    // keep the fallback
  }
  return fallback;
}

/**
 * The chat service's keyset cursor for a message: base64url JSON of its
 * createdAt and id (chat/src/cursor.ts). Built here only to page strictly
 * after a message the admin already holds.
 */
function messageCursor(m: ChatMessage): string {
  return Buffer.from(
    JSON.stringify({ t: new Date(m.createdAt).toISOString(), id: m.id }),
    "utf-8",
  ).toString("base64url");
}

/** False for a value that URL parsing would not keep as one path segment. */
function isSegment(value: string): boolean {
  return value !== "" && value !== "." && value !== "..";
}

/** Encode a value taken from input for use as one URL path segment. */
function segment(value: string): string {
  if (!isSegment(value)) throw new Error("invalid chat id");
  return encodeURIComponent(value);
}

function attachmentPayload(
  attachment: ChatMessageAttachment | undefined,
): Record<string, unknown> {
  if (!attachment) return {};
  return {
    attachmentBytes: Buffer.from(attachment.bytes).toString("base64"),
    attachmentFilename: attachment.filename,
    attachmentSize: attachment.size,
  };
}

function authorshipPayload(
  authorship: ChatMessageAuthorship | undefined,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (authorship?.authorEmail) payload.authorEmail = authorship.authorEmail;
  if (authorship?.authorName) payload.authorName = authorship.authorName;
  if (authorship?.origin) payload.origin = authorship.origin;
  return payload;
}

export class HttpChatClient implements ChatClient {
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly baseUrl: string,
    private readonly adminToken: string,
    opts?: { fetchFn?: typeof fetch },
  ) {
    this.fetchFn = opts?.fetchFn ?? fetch;
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.adminToken}`,
      "Content-Type": "application/json",
    };
  }

  async listThreads(
    agentId?: string,
    opts?: ListThreadsOptions,
  ): Promise<ListThreadsResult> {
    const params = new URLSearchParams();
    if (agentId) params.set("agentId", agentId);
    if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts?.offset !== undefined) params.set("offset", String(opts.offset));
    if (opts?.order) params.set("order", opts.order);
    if (opts?.q) params.set("q", opts.q);
    if (opts?.activitySince) params.set("activitySince", opts.activitySince);
    if (opts?.cursor) params.set("cursor", opts.cursor);
    if (opts?.archived) params.set("archived", opts.archived);
    const qs = params.size > 0 ? `?${params}` : "";
    const res = await this.fetchFn(`${this.baseUrl}/threads${qs}`, {
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(
        `chat-service GET /threads failed: ${res.status} ${res.statusText}`,
      );
    }
    return res.json() as Promise<ListThreadsResult>;
  }

  async getThread(id: string): Promise<ChatThread> {
    const res = await this.fetchFn(`${this.baseUrl}/threads/${segment(id)}`, {
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(
        `chat-service GET /threads/${id} failed: ${res.status} ${res.statusText}`,
      );
    }
    return res.json() as Promise<ChatThread>;
  }

  async createThread(
    agentId: string,
    opts?: CreateThreadOptions,
  ): Promise<ChatThread> {
    const res = await this.fetchFn(`${this.baseUrl}/threads`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify({
        agentId,
        ...(opts?.title ? { title: opts.title } : {}),
        ...(opts?.memberId ? { memberId: opts.memberId } : {}),
        ...(opts?.kind ? { kind: opts.kind } : {}),
        ...(opts?.askFromAgentId
          ? { askFromAgentId: opts.askFromAgentId }
          : {}),
        ...(opts?.askDepth !== undefined ? { askDepth: opts.askDepth } : {}),
        ...(opts?.createdByEmail
          ? { createdByEmail: opts.createdByEmail }
          : {}),
        ...(opts?.origin ? { origin: opts.origin } : {}),
      }),
    });
    if (!res.ok) {
      throw new Error(
        `chat-service POST /threads failed: ${res.status} ${res.statusText}`,
      );
    }
    return res.json() as Promise<ChatThread>;
  }

  async updateThread(
    id: string,
    data: UpdateThreadOptions,
  ): Promise<ChatThread> {
    const res = await this.fetchFn(`${this.baseUrl}/threads/${segment(id)}`, {
      method: "PATCH",
      headers: this.authHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      throw new Error(
        `chat-service PATCH /threads/${id} failed: ${res.status} ${res.statusText}`,
      );
    }
    return res.json() as Promise<ChatThread>;
  }

  async deleteThread(id: string): Promise<void> {
    const res = await this.fetchFn(`${this.baseUrl}/threads/${segment(id)}`, {
      method: "DELETE",
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(
        `chat-service DELETE /threads/${id} failed: ${res.status} ${res.statusText}`,
      );
    }
  }

  async listMessages(
    threadId: string,
    opts?: ListMessagesOptions,
  ): Promise<ListMessagesResult> {
    const params = new URLSearchParams();
    if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts?.offset !== undefined) params.set("offset", String(opts.offset));
    if (opts?.order) params.set("order", opts.order);
    if (opts?.before) params.set("before", opts.before);
    if (opts?.after) params.set("after", opts.after);
    const qs = params.size > 0 ? `?${params}` : "";
    const res = await this.fetchFn(
      `${this.baseUrl}/threads/${segment(threadId)}/messages${qs}`,
      {
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(
        `chat-service GET /threads/${threadId}/messages failed: ${res.status} ${res.statusText}`,
      );
    }
    const result = (await res.json()) as ListMessagesResult;
    if (opts?.since) {
      return {
        ...result,
        messages: filterSince(result.messages, opts.since, opts.order),
      };
    }
    return result;
  }

  async createMessage(
    threadId: string,
    role: string,
    body: string,
    attachment?: MessageAttachment,
    authorship?: ChatMessageAuthorship,
  ): Promise<ChatMessage> {
    const res = await this.postMessage(threadId, {
      role,
      body,
      ...authorshipPayload(authorship),
      ...attachmentPayload(attachment),
    });
    return res.json() as Promise<ChatMessage>;
  }

  async sendUserMessage(
    opts: SendUserMessageOptions,
  ): Promise<SendUserMessageResult> {
    const res = await this.postMessage(opts.threadId, {
      role: "user",
      body: opts.body,
      ...authorshipPayload(opts.authorship),
      ...attachmentPayload(opts.attachment),
      ...(opts.clientRequestId
        ? { clientRequestId: opts.clientRequestId }
        : {}),
    });
    return {
      message: (await res.json()) as ChatMessage,
      replayed: res.status === 200,
    };
  }

  private async postMessage(
    threadId: string,
    payload: Record<string, unknown>,
  ): Promise<Response> {
    const res = await this.fetchFn(
      `${this.baseUrl}/threads/${segment(threadId)}/messages`,
      {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(payload),
      },
    );
    if (res.status === 413) {
      throw new MessageTooLongError(
        await errorDetail(res, "Message is too long to send."),
      );
    }
    if (res.status === 409) {
      throw new ChatConflictError(await errorDetail(res, "Conflict"));
    }
    if (!res.ok) {
      throw new Error(
        `chat-service POST /threads/${threadId}/messages failed: ${res.status} ${res.statusText}`,
      );
    }
    return res;
  }

  async startThreadAndSend(
    opts: StartThreadAndSendOptions,
  ): Promise<StartThreadAndSendResult> {
    const res = await this.fetchFn(`${this.baseUrl}/threads/start-and-send`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify({
        agentId: opts.agentId,
        body: opts.body,
        ...(opts.title ? { title: opts.title } : {}),
        ...(opts.clientRequestId
          ? { clientRequestId: opts.clientRequestId }
          : {}),
        ...authorshipPayload(opts.authorship),
        ...attachmentPayload(opts.attachment),
      }),
    });
    if (res.status === 413) {
      throw new MessageTooLongError(
        await errorDetail(res, "Message is too long to send."),
      );
    }
    if (!res.ok) {
      throw new Error(
        `chat-service POST /threads/start-and-send failed: ${res.status} ${res.statusText}`,
      );
    }
    const out = (await res.json()) as Omit<
      StartThreadAndSendResult,
      "replayed"
    >;
    return { ...out, replayed: res.status === 200 };
  }

  async getMessage(
    threadId: string,
    messageId: string,
  ): Promise<ChatMessage | null> {
    if (!isSegment(threadId) || !isSegment(messageId)) return null;
    const res = await this.fetchFn(
      `${this.baseUrl}/threads/${segment(threadId)}/messages/${segment(messageId)}`,
      { headers: this.authHeaders() },
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(
        `chat-service GET /threads/${threadId}/messages/${messageId} failed: ${res.status} ${res.statusText}`,
      );
    }
    return res.json() as Promise<ChatMessage>;
  }

  async cancelMessage(
    threadId: string,
    messageId: string,
  ): Promise<ChatMessage | null> {
    if (!isSegment(threadId) || !isSegment(messageId)) return null;
    const res = await this.fetchFn(
      `${this.baseUrl}/threads/${segment(threadId)}/messages/${segment(messageId)}/cancel`,
      { method: "POST", headers: this.authHeaders() },
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(
        `chat-service POST /threads/${threadId}/messages/${messageId}/cancel failed: ${res.status} ${res.statusText}`,
      );
    }
    return res.json() as Promise<ChatMessage>;
  }

  async listAuthorSendTimes(
    authorEmail: string,
    since: Date,
    limit: number,
  ): Promise<string[] | null> {
    const params = new URLSearchParams({
      authorEmail,
      since: since.toISOString(),
      limit: String(limit),
    });
    const res = await this.fetchFn(
      `${this.baseUrl}/threads/author-sends?${params}`,
      { headers: this.authHeaders() },
    );
    // An older chat service has no such route: /threads/:id answers 404.
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(
        `chat-service GET /threads/author-sends failed: ${res.status} ${res.statusText}`,
      );
    }
    return ((await res.json()) as { sentAt: string[] }).sentAt;
  }

  async listMessagesAfter(
    threadId: string,
    after: ChatMessage,
    limit: number,
  ): Promise<ChatMessage[]> {
    const result = await this.listMessages(threadId, {
      order: "asc",
      after: messageCursor(after),
      limit,
    });
    return result.messages;
  }

  async getThreadStats(threadId: string): Promise<ThreadStats> {
    const res = await this.fetchFn(
      `${this.baseUrl}/threads/${segment(threadId)}/stats`,
      {
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(
        `chat-service GET /threads/${threadId}/stats failed: ${res.status} ${res.statusText}`,
      );
    }
    return res.json() as Promise<ThreadStats>;
  }

  async getAttachment(
    threadId: string,
    messageId: string,
  ): Promise<{ bytes: Uint8Array; filename: string } | null> {
    if (!isSegment(threadId) || !isSegment(messageId)) return null;
    const res = await this.fetchFn(
      `${this.baseUrl}/threads/${segment(threadId)}/messages/${segment(messageId)}/attachment`,
      { headers: { Authorization: `Bearer ${this.adminToken}` } },
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(
        `chat-service GET /threads/${threadId}/messages/${messageId}/attachment failed: ${res.status} ${res.statusText}`,
      );
    }
    const filename = parseAttachmentFilename(
      res.headers.get("content-disposition"),
    );
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, filename };
  }
}

/**
 * Extract the filename from a `Content-Disposition: attachment;
 * filename="x"` header (as sent by chat/src/routes/messages.ts's
 * getAttachmentRoute). Falls back to a generic name if the header is
 * missing or unparsable.
 */
function parseAttachmentFilename(header: string | null): string {
  if (!header) return "attachment";
  const match = header.match(/filename="?([^";]+)"?/);
  return match?.[1] ?? "attachment";
}

// ─── Noop implementation ──────────────────────────────────────────────────────

export class NoopChatClient implements ChatClient {
  async listThreads(
    _agentId?: string,
    _opts?: ListThreadsOptions,
  ): Promise<ListThreadsResult> {
    return { threads: [], total: 0, limit: 50, offset: 0 };
  }

  async getThread(_id: string): Promise<ChatThread> {
    return {
      id: "",
      agentId: "",
      title: null,
      memberId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  async createThread(
    _agentId: string,
    _opts?: CreateThreadOptions,
  ): Promise<ChatThread> {
    return {
      id: "",
      agentId: _agentId,
      title: null,
      memberId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  async updateThread(
    _id: string,
    data: UpdateThreadOptions,
  ): Promise<ChatThread> {
    return {
      id: _id,
      agentId: "",
      title: data.title ?? null,
      memberId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  async deleteThread(_id: string): Promise<void> {
    // noop
  }

  async listMessages(
    _threadId: string,
    _opts?: ListMessagesOptions,
  ): Promise<ListMessagesResult> {
    return { messages: [], total: 0, limit: 50, offset: 0 };
  }

  async createMessage(
    threadId: string,
    role: string,
    body: string,
    attachment?: MessageAttachment,
    authorship?: ChatMessageAuthorship,
  ): Promise<ChatMessage> {
    return {
      id: "",
      threadId,
      role,
      body,
      createdAt: new Date().toISOString(),
      claimedBy: null,
      repliedAt: null,
      tokens: null,
      costUsd: null,
      errorKind: null,
      attachmentFilename: attachment?.filename ?? null,
      attachmentSize: attachment?.size ?? null,
      progressPhase: null,
      progressSeq: 0,
      cancelRequestedAt: null,
      authorEmail: authorship?.authorEmail ?? null,
      authorName: authorship?.authorName ?? null,
      origin: authorship?.origin ?? null,
      inReplyToMessageId: null,
    };
  }

  async getThreadStats(_threadId: string): Promise<ThreadStats> {
    return {
      messageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCostUsd: 0,
    };
  }

  async getAttachment(
    _threadId: string,
    _messageId: string,
  ): Promise<{ bytes: Uint8Array; filename: string } | null> {
    return null;
  }
}
