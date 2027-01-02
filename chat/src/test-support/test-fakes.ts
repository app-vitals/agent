/**
 * chat/src/test-support/test-fakes.ts
 * In-memory fake implementations for smoke tests.
 * Do not import from production code paths.
 */

import { PROGRESS_PHASES } from "@app-vitals/agent-lib/progress-phases";
import type { Prisma } from "../../prisma/client/client.ts";
import { decodeCursor, encodeCursor } from "../cursor.ts";
import { BadRequestError, ConflictError } from "../errors.ts";
import type {
  ClientRequestKey,
  Message,
  MessageServiceLike,
} from "../message-service.ts";
import type {
  Thread,
  ThreadServiceLike,
  ThreadStats,
} from "../thread-service.ts";
import type { ChatToken, ChatTokenServiceLike } from "../token-service.ts";

// ─── Token fakes ──────────────────────────────────────────────────────────────

export function fakeAdminTokenService(
  adminToken = "admin-token",
): ChatTokenServiceLike {
  return {
    async create(label?: string, agentId?: string) {
      return {
        token: {
          id: "tok-new",
          token: "hash-new",
          label: label ?? null,
          agentId: agentId ?? null,
          createdAt: new Date(),
          revokedAt: null,
        },
        rawToken: "raw-token-value",
      };
    },
    async validate(raw: string) {
      return raw === adminToken ? { id: "tok-admin", agentId: null } : null;
    },
    async revoke(tokenId: string) {
      if (tokenId === "nonexistent") return null;
      return {
        id: tokenId,
        token: "hash",
        label: null,
        agentId: null,
        createdAt: new Date(),
        revokedAt: new Date(),
      };
    },
    async list(): Promise<ChatToken[]> {
      return [];
    },
    async update() {
      return null;
    },
    async seed() {
      return 0;
    },
  };
}

export function fakeAgentTokenService(
  agentToken = "agent-token",
  agentId = "agent-1",
): ChatTokenServiceLike {
  return {
    async create(label?: string, aid?: string) {
      return {
        token: {
          id: "tok-agent",
          token: "hash-agent",
          label: label ?? null,
          agentId: aid ?? agentId,
          createdAt: new Date(),
          revokedAt: null,
        },
        rawToken: "raw-agent",
      };
    },
    async validate(raw: string) {
      return raw === agentToken ? { id: "tok-agent", agentId } : null;
    },
    async revoke() {
      return null;
    },
    async list(): Promise<ChatToken[]> {
      return [];
    },
    async update() {
      return null;
    },
    async seed() {
      return 0;
    },
  };
}

// ─── Thread fakes ─────────────────────────────────────────────────────────────

export function fakeThreadService(
  threads: Thread[] = [],
): ThreadServiceLike & { _threads: Thread[] } {
  const store: Thread[] = [...threads];
  let counter = 1;

  return {
    _threads: store,
    async create(data) {
      const thread: Thread = {
        id: `thread-${counter++}`,
        agentId: data.agentId,
        memberId: data.memberId ?? null,
        title: data.title ?? null,
        kind: data.kind ?? null,
        askFromAgentId: data.askFromAgentId ?? null,
        askDepth: data.askDepth ?? null,
        createdByEmail: data.createdByEmail ?? null,
        origin: data.origin ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
        lastActivityAt: null,
        archivedAt: null,
      };
      store.push(thread);
      return thread;
    },
    async findById(id) {
      return store.find((t) => t.id === id) ?? null;
    },
    async list(filter = {}) {
      let results = store;
      if (filter.agentId !== undefined)
        results = results.filter((t) => t.agentId === filter.agentId);
      if (filter.memberId !== undefined)
        results = results.filter((t) => t.memberId === filter.memberId);
      if (filter.q)
        results = results.filter((t) =>
          (t.title ?? "")
            .toLowerCase()
            .includes((filter.q ?? "").toLowerCase()),
        );
      const archived = filter.archived ?? "exclude";
      if (archived === "exclude")
        results = results.filter((t) => t.archivedAt === null);
      if (archived === "only")
        results = results.filter((t) => t.archivedAt !== null);
      const since = filter.activitySince;
      if (since !== undefined)
        results = results.filter(
          (t) => t.lastActivityAt !== null && t.lastActivityAt >= since,
        );
      const limit = Math.min(filter.limit ?? 50, 200);
      if (filter.order !== "activity") {
        if (filter.cursor !== undefined)
          throw new BadRequestError("cursor requires order=activity");
        const offset = filter.offset ?? 0;
        return {
          threads: results.slice(offset, offset + limit),
          total: results.length,
        };
      }
      // lastActivityAt desc (nulls last), id desc — mirrors ThreadService.
      const key = (t: Thread) => t.lastActivityAt?.getTime() ?? -Infinity;
      const sorted = [...results].sort(
        (a, b) => key(b) - key(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      );
      let page = sorted;
      if (filter.cursor !== undefined) {
        const c = decodeCursor(filter.cursor);
        const ck = c.at?.getTime() ?? -Infinity;
        page = sorted.filter(
          (t) => key(t) < ck || (key(t) === ck && t.id < c.id),
        );
      } else {
        page = sorted.slice(filter.offset ?? 0);
      }
      const threads = page.slice(0, limit);
      const last = threads[threads.length - 1];
      return {
        threads,
        total: results.length,
        nextCursor:
          page.length > limit && last
            ? encodeCursor(last.lastActivityAt, last.id)
            : null,
      };
    },
    async update(id, data) {
      const idx = store.findIndex((t) => t.id === id);
      if (idx === -1) return null;
      const thread = store[idx];
      if (thread === undefined) return null;
      const updated: Thread = {
        ...thread,
        title: data.title !== undefined ? data.title : thread.title,
        memberId: data.memberId !== undefined ? data.memberId : thread.memberId,
        updatedAt: new Date(),
      };
      store[idx] = updated;
      return updated;
    },
    async delete(id) {
      const idx = store.findIndex((t) => t.id === id);
      if (idx === -1) return null;
      const [deleted] = store.splice(idx, 1);
      return deleted ?? null;
    },
    async archive(id) {
      const thread = store.find((t) => t.id === id);
      if (!thread) return { status: "not_found", thread: null };
      thread.archivedAt ??= new Date();
      return { status: "archived", thread };
    },
    async unarchive(id) {
      const thread = store.find((t) => t.id === id);
      if (!thread) return null;
      thread.archivedAt = null;
      return thread;
    },
    async getStats(_thread: Thread): Promise<ThreadStats> {
      // Fake has no message store — return zeros.
      return {
        messageCount: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCostUsd: 0,
      };
    },
  };
}

// ─── Message fakes ────────────────────────────────────────────────────────────

/**
 * `threads` (optional) lets claimNext() resolve each message's owning agent
 * and kind — pass a fakeThreadService's `_threads` array to share its store.
 */
export function fakeMessageService(
  messages: Message[] = [],
  threads: Thread[] = [],
): MessageServiceLike & { _messages: Message[] } {
  const store: Message[] = [...messages];
  let counter = 1;

  const requests = new Map<string, { threadId: string; messageId: string }>();
  const requestKey = (k: ClientRequestKey) => `${k.author}\u0000${k.id}`;

  const service: MessageServiceLike & { _messages: Message[] } = {
    _messages: store,
    async createOnce(threadId, data, key) {
      const prior = requests.get(requestKey(key));
      if (prior) {
        if (prior.threadId !== threadId) {
          throw new ConflictError(
            "clientRequestId was already used to send to another thread",
          );
        }
        const message = store.find((m) => m.id === prior.messageId) as Message;
        return { message, replayed: true };
      }
      const message = await service.create(threadId, data);
      requests.set(requestKey(key), { threadId, messageId: message.id });
      return { message, replayed: false };
    },
    async startThreadAndSend(input) {
      const key = input.clientRequest;
      const prior = key ? requests.get(requestKey(key)) : undefined;
      if (prior) {
        return {
          thread: threads.find((t) => t.id === prior.threadId) as Thread,
          message: store.find((m) => m.id === prior.messageId) as Message,
          replayed: true,
        };
      }
      const thread: Thread = {
        id: `thread-start-${threads.length + 1}-${counter}`,
        agentId: input.thread.agentId,
        memberId: input.thread.memberId ?? null,
        title: input.thread.title ?? null,
        kind: null,
        askFromAgentId: null,
        askDepth: null,
        createdByEmail: input.thread.createdByEmail ?? null,
        origin: input.thread.origin ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
        lastActivityAt: null,
        archivedAt: null,
      };
      threads.push(thread);
      const message = await service.create(thread.id, {
        ...input.message,
        role: "user",
      });
      if (key) {
        requests.set(requestKey(key), {
          threadId: thread.id,
          messageId: message.id,
        });
      }
      return { thread, message, replayed: false };
    },
    async create(threadId, data) {
      const msg: Message = {
        id: `msg-${counter++}`,
        threadId,
        role: data.role,
        body: data.body,
        tokens: (data.tokens ?? null) as Prisma.JsonValue | null,
        costUsd: data.costUsd ?? null,
        attachmentFilename: data.attachmentFilename ?? null,
        attachmentSize: data.attachmentSize ?? null,
        attachmentBytes: (data.attachmentBytes ?? null) as Prisma.Bytes | null,
        claimed: false,
        claimedAt: null,
        claimedBy: null,
        heartbeatAt: null,
        progressPhase: null,
        progressSeq: 0,
        cancelRequestedAt: null,
        repliedAt: null,
        errorKind: null,
        authorEmail: data.authorEmail ?? null,
        authorName: data.authorName ?? null,
        origin: data.origin ?? null,
        inReplyToMessageId: null,
        createdAt: new Date(),
      };
      store.push(msg);
      return msg;
    },
    async findById(id) {
      return store.find((m) => m.id === id) ?? null;
    },
    async list(threadId, filter = {}) {
      const results = store.filter((m) => m.threadId === threadId);
      const limit = Math.min(filter.limit ?? 50, 200);
      const keyset =
        filter.order !== undefined ||
        filter.before !== undefined ||
        filter.after !== undefined;
      if (!keyset) {
        const offset = filter.offset ?? 0;
        return {
          messages: results.slice(offset, offset + limit),
          total: results.length,
        };
      }
      // Fake ids are insertion-ordered, so insertion order is (createdAt, id).
      const pos = (id: string) => results.findIndex((m) => m.id === id);
      let lo = 0;
      let hi = results.length;
      if (filter.before !== undefined)
        hi = Math.min(hi, pos(decodeCursor(filter.before).id));
      if (filter.after !== undefined)
        lo = Math.max(lo, pos(decodeCursor(filter.after).id) + 1);
      const window = results.slice(lo, Math.max(lo, hi));
      const ordered = filter.order === "desc" ? [...window].reverse() : window;
      const cursored =
        filter.before !== undefined || filter.after !== undefined;
      const page = cursored ? ordered : ordered.slice(filter.offset ?? 0);
      const messages = page.slice(0, limit);
      const last = messages[messages.length - 1];
      return {
        messages,
        total: results.length,
        nextCursor:
          page.length > limit && last
            ? encodeCursor(last.createdAt, last.id)
            : null,
      };
    },
    async update(id, data) {
      const idx = store.findIndex((m) => m.id === id);
      if (idx === -1) return null;
      const msg = store[idx];
      if (msg === undefined) return null;
      const updated: Message = {
        ...msg,
        body: data.body !== undefined ? data.body : msg.body,
        tokens:
          data.tokens !== undefined
            ? ((data.tokens ?? null) as Prisma.JsonValue | null)
            : msg.tokens,
        costUsd: data.costUsd !== undefined ? data.costUsd : msg.costUsd,
        errorKind:
          data.errorKind !== undefined ? data.errorKind : msg.errorKind,
      };
      store[idx] = updated;
      return updated;
    },
    async delete(id) {
      const idx = store.findIndex((m) => m.id === id);
      if (idx === -1) return null;
      const [deleted] = store.splice(idx, 1);
      return deleted ?? null;
    },
    async clearAttachmentBytes(id) {
      const msg = store.find((m) => m.id === id);
      if (!msg) return null;
      msg.attachmentBytes = null;
      return msg;
    },
    async claim(threadId, claimedBy) {
      const msg = store.find(
        (m) => m.threadId === threadId && m.role === "user" && !m.claimed,
      );
      if (!msg) return null;
      msg.claimed = true;
      msg.claimedAt = new Date();
      msg.claimedBy = claimedBy;
      return msg;
    },
    async claimNext(agentId, claimedBy) {
      const inFlight = (threadId: string) =>
        store.some(
          (m) =>
            m.threadId === threadId &&
            m.role === "user" &&
            m.claimed &&
            m.repliedAt === null,
        );
      for (const msg of store) {
        const thread = threads.find((t) => t.id === msg.threadId);
        if (
          thread?.agentId !== agentId ||
          msg.role !== "user" ||
          msg.claimed ||
          inFlight(msg.threadId)
        )
          continue;
        msg.claimed = true;
        msg.claimedAt = new Date();
        msg.claimedBy = claimedBy;
        return { message: msg, thread: { id: thread.id, kind: thread.kind } };
      }
      return null;
    },
    async heartbeat(id, claimedBy, phase) {
      if (phase !== undefined && !PROGRESS_PHASES.includes(phase as never)) {
        throw new BadRequestError(
          `invalid phase: ${phase} (must be one of ${PROGRESS_PHASES.join(", ")})`,
        );
      }
      const msg = store.find((m) => m.id === id);
      if (
        msg?.role !== "user" ||
        !msg.claimed ||
        msg.repliedAt !== null ||
        msg.claimedBy !== claimedBy
      )
        return null;
      msg.heartbeatAt = new Date();
      msg.progressSeq += 1;
      if (phase !== undefined) msg.progressPhase = phase;
      return msg;
    },
    async reply(messageId, data) {
      const userMsg = store.find((m) => m.id === messageId);
      if (!userMsg || userMsg.repliedAt !== null) return null;
      userMsg.repliedAt = new Date();
      const assistant: Message = {
        id: `msg-${counter++}`,
        threadId: userMsg.threadId,
        role: "assistant",
        body: data.body,
        tokens: (data.tokens ?? null) as Prisma.JsonValue | null,
        costUsd: data.costUsd ?? null,
        attachmentFilename: data.attachmentFilename ?? null,
        attachmentSize: data.attachmentSize ?? null,
        attachmentBytes: (data.attachmentBytes ?? null) as Prisma.Bytes | null,
        claimed: false,
        claimedAt: null,
        claimedBy: null,
        heartbeatAt: null,
        progressPhase: null,
        progressSeq: 0,
        cancelRequestedAt: null,
        repliedAt: null,
        errorKind: data.errorKind ?? null,
        authorEmail: null,
        authorName: null,
        origin: null,
        inReplyToMessageId: messageId,
        createdAt: new Date(),
      };
      store.push(assistant);
      return { userMessage: userMsg, assistantMessage: assistant };
    },
    async requestCancel(id) {
      const msg = store.find((m) => m.id === id);
      if (!msg) return null;
      msg.cancelRequestedAt = new Date();
      return msg;
    },
    async listAuthorSendTimes(authorEmail, since, limit) {
      return store
        .filter(
          (m) =>
            m.authorEmail === authorEmail &&
            m.role === "user" &&
            m.createdAt.getTime() >= since.getTime(),
        )
        .map((m) => m.createdAt)
        .sort((a, b) => b.getTime() - a.getTime())
        .slice(0, limit);
    },
  };
  return service;
}
