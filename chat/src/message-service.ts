/**
 * chat/src/message-service.ts
 * MessageService — CRUD for messages + queue operations (claim/reply).
 */

import { PROGRESS_PHASES } from "@app-vitals/agent-lib/progress-phases";
import { Prisma } from "../prisma/client/client.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { BadRequestError } from "./errors.ts";
import type { Message, PrismaClient } from "./index.ts";

export type { Message };

/** Json value accepted by both service callers and Prisma's NullableJson fields. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface MessageListFilter {
  limit?: number;
  offset?: number;
  /** Sort direction on createdAt (default "asc"). */
  order?: "asc" | "desc";
  /** Opaque cursor: return only messages strictly older than this one. */
  before?: string;
  /** Opaque cursor: return only messages strictly newer than this one. */
  after?: string;
}

export interface MessageListResult {
  messages: Omit<Message, "attachmentBytes">[];
  total: number;
  /**
   * Cursor of the last returned message when more remain in the requested
   * direction, else null. Present only when order/before/after was used.
   */
  nextCursor?: string | null;
}

/** The thread a claimNext() claim came from. */
export interface ClaimedThread {
  id: string;
  /** Thread kind ("ask" for agent-to-agent asks), or null. */
  kind: string | null;
}

/** Result of claimNext(): the claimed message and its thread. */
export interface ClaimNextResult {
  message: Message;
  thread: ClaimedThread;
}

/**
 * How many times claimNext() re-runs its pick when the chosen message was
 * taken between the pick and the conditional update. Each retry starts a new
 * statement snapshot, so a lost race is resolved within a handful of tries.
 */
const CLAIM_NEXT_MAX_ATTEMPTS = 5;

/** Surfaces a message or thread can be recorded as coming through. */
export const MESSAGE_ORIGINS: readonly string[] = ["console", "mcp"];

export interface MessageServiceLike {
  create(
    threadId: string,
    data: {
      role: string;
      body: string;
      tokens?: JsonValue;
      costUsd?: number;
      attachmentFilename?: string;
      attachmentSize?: number;
      attachmentBytes?: Uint8Array;
      /** Admin-only authorship (see MessageAuthorship). */
      authorEmail?: string;
      authorName?: string;
      origin?: string;
    },
  ): Promise<Message>;

  findById(id: string): Promise<Message | null>;

  /**
   * List a thread's messages without their `attachmentBytes` — the bytea
   * column is loaded only by `findById` for the attachment route, so a poll
   * over a thread with retained audio replies never pulls megabytes per call.
   */
  list(
    threadId: string,
    filter?: MessageListFilter,
  ): Promise<MessageListResult>;

  update(
    id: string,
    data: {
      body?: string;
      tokens?: JsonValue;
      costUsd?: number | null;
      errorKind?: string | null;
    },
  ): Promise<Message | null>;

  delete(id: string): Promise<Message | null>;

  /**
   * Drop the attachment bytes for a message, retaining only its metadata.
   * Used after the agent pulls a file into its workspace so content is not
   * retained long-term. Returns the updated message or null if not found.
   */
  clearAttachmentBytes(id: string): Promise<Message | null>;

  /**
   * Atomically claim the next unclaimed user message in a thread.
   * Returns the claimed message, or null if no unclaimed messages exist.
   */
  claim(threadId: string, claimedBy: string): Promise<Message | null>;

  /**
   * Atomically claim the oldest queued user message across all of
   * `agentId`'s threads. Threads that already have a claimed, unanswered user
   * message are skipped, so one thread's queue is answered in order and never
   * concurrently. Safe under concurrent callers (multiple replicas): the
   * candidate thread row is locked (`FOR UPDATE SKIP LOCKED`) for the claim
   * and the message is claimed with a conditional update, retried on a lost
   * race. Returns null when nothing is queued.
   */
  claimNext(
    agentId: string,
    claimedBy: string,
  ): Promise<ClaimNextResult | null>;

  /**
   * Bump a claimed message's heartbeatAt to now — proof of life for a
   * long-running reply. Scoped to the claim's owner: returns null unless the
   * message is an unreplied user message currently claimed by `claimedBy`.
   *
   * When `phase` is provided it must be one of PROGRESS_PHASES — otherwise
   * this throws BadRequestError and no write happens. progressSeq is always
   * incremented by exactly 1 in the same update as heartbeatAt (and
   * progressPhase, when phase is given) — last-write-wins, not an
   * append-only log.
   */
  heartbeat(
    id: string,
    claimedBy: string,
    phase?: string,
  ): Promise<Message | null>;

  /**
   * Post an agent reply to a claimed message.
   * Creates an assistant message and marks the user message with repliedAt.
   * The assistant message's `inReplyToMessageId` is the answered message's
   * id, so a client waiting on one of several queued messages finds its own
   * reply.
   * Returns null if the user message is not found.
   *
   * When `errorKind` is set it is stamped on the assistant message (e.g.
   * "cancelled" / "incomplete" / "stalled") so the UI can render a Retry
   * affordance. The whole reply runs in a single transaction — a partial
   * failure never leaves repliedAt set with no assistant message.
   *
   * `attachmentFilename`/`attachmentSize`/`attachmentBytes` are optional and,
   * when provided, are written onto the created assistant message — same
   * shape and semantics as `create()`'s attachment fields.
   */
  reply(
    messageId: string,
    data: {
      body: string;
      tokens?: JsonValue;
      costUsd?: number;
      errorKind?: string | null;
      attachmentFilename?: string;
      attachmentSize?: number;
      attachmentBytes?: Uint8Array;
    },
  ): Promise<{ userMessage: Message; assistantMessage: Message } | null>;

  /**
   * Request cancellation of an in-flight reply by stamping cancelRequestedAt.
   * The claiming agent observes this on its next heartbeat tick and aborts.
   * Returns the updated message, or null if the message is not found.
   */
  requestCancel(id: string): Promise<Message | null>;
}

export class MessageService implements MessageServiceLike {
  constructor(
    private prisma: PrismaClient,
    private clock: Clock = SystemClock(),
  ) {}

  async create(
    threadId: string,
    data: {
      role: string;
      body: string;
      tokens?: JsonValue;
      costUsd?: number;
      attachmentFilename?: string;
      attachmentSize?: number;
      attachmentBytes?: Uint8Array;
      authorEmail?: string;
      authorName?: string;
      origin?: string;
    },
  ): Promise<Message> {
    // One explicit instant for both the message and the thread bump: Prisma
    // fills @default(now()) client-side, so it could not be matched in SQL.
    const at = new Date();
    const [message] = await this.prisma.$transaction([
      this.prisma.message.create({
        data: {
          createdAt: at,
          threadId,
          role: data.role,
          body: data.body,
          tokens:
            data.tokens !== undefined
              ? (data.tokens as Prisma.InputJsonValue)
              : Prisma.DbNull,
          costUsd: data.costUsd ?? null,
          attachmentFilename: data.attachmentFilename ?? null,
          attachmentSize: data.attachmentSize ?? null,
          attachmentBytes: data.attachmentBytes
            ? toBytes(data.attachmentBytes)
            : null,
          authorEmail: data.authorEmail ?? null,
          authorName: data.authorName ?? null,
          origin: data.origin ?? null,
        },
      }),
      this.bumpThreadActivity(threadId, at),
    ]);
    return message;
  }

  /**
   * Raw SQL (not thread.update) so Prisma's @updatedAt does not also move:
   * the default `updatedAt` ordering and offset paging stay unchanged.
   * Monotonic — never moves lastActivityAt backwards.
   */
  private bumpThreadActivity(threadId: string, at: Date) {
    // ISO string cast to a UTC timestamp: Prisma stores timestamp(3) as UTC.
    const iso = at.toISOString();
    return this.prisma
      .$executeRaw`UPDATE "Thread" SET "lastActivityAt" = GREATEST(COALESCE("lastActivityAt", (${iso}::timestamptz AT TIME ZONE 'UTC')), (${iso}::timestamptz AT TIME ZONE 'UTC')) WHERE "id" = ${threadId}`;
  }

  async findById(id: string): Promise<Message | null> {
    return this.prisma.message.findUnique({ where: { id } });
  }

  async list(
    threadId: string,
    filter: MessageListFilter = {},
  ): Promise<MessageListResult> {
    const limit = Math.min(filter.limit ?? 50, 200);
    const offset = filter.offset ?? 0;
    const keyset =
      filter.order !== undefined ||
      filter.before !== undefined ||
      filter.after !== undefined;

    if (!keyset) {
      const [messages, total] = await Promise.all([
        this.prisma.message.findMany({
          where: { threadId },
          orderBy: { createdAt: "asc" },
          take: limit,
          skip: offset,
          omit: { attachmentBytes: true },
        }),
        this.prisma.message.count({ where: { threadId } }),
      ]);
      return { messages, total };
    }

    const dir = filter.order ?? "asc";
    const and: Prisma.MessageWhereInput[] = [{ threadId }];
    if (filter.before !== undefined) {
      const c = decodeCursor(filter.before);
      and.push(keysetWhere(c, "lt"));
    }
    if (filter.after !== undefined) {
      const c = decodeCursor(filter.after);
      and.push(keysetWhere(c, "gt"));
    }
    const cursored = filter.before !== undefined || filter.after !== undefined;

    const [rows, total] = await Promise.all([
      this.prisma.message.findMany({
        where: { AND: and },
        orderBy: [{ createdAt: dir }, { id: dir }],
        take: limit + 1,
        skip: cursored ? 0 : offset,
        omit: { attachmentBytes: true },
      }),
      this.prisma.message.count({ where: { threadId } }),
    ]);
    const messages = rows.slice(0, limit);
    const last = messages[messages.length - 1];
    const nextCursor =
      rows.length > limit && last
        ? encodeCursor(last.createdAt, last.id)
        : null;
    return { messages, total, nextCursor };
  }

  async update(
    id: string,
    data: {
      body?: string;
      tokens?: JsonValue;
      costUsd?: number | null;
      errorKind?: string | null;
    },
  ): Promise<Message | null> {
    const updateData: Prisma.MessageUpdateInput = {};
    if (data.body !== undefined) updateData.body = data.body;
    if (data.tokens !== undefined)
      updateData.tokens = data.tokens as Prisma.InputJsonValue;
    if (data.costUsd !== undefined) updateData.costUsd = data.costUsd;
    if (data.errorKind !== undefined) updateData.errorKind = data.errorKind;

    try {
      return await this.prisma.message.update({
        where: { id },
        data: updateData,
      });
    } catch (err: unknown) {
      if (isPrismaNotFound(err)) return null;
      throw err;
    }
  }

  async delete(id: string): Promise<Message | null> {
    try {
      return await this.prisma.message.delete({ where: { id } });
    } catch (err: unknown) {
      if (isPrismaNotFound(err)) return null;
      throw err;
    }
  }

  async clearAttachmentBytes(id: string): Promise<Message | null> {
    try {
      return await this.prisma.message.update({
        where: { id },
        data: { attachmentBytes: null },
      });
    } catch (err: unknown) {
      if (isPrismaNotFound(err)) return null;
      throw err;
    }
  }

  async claim(threadId: string, claimedBy: string): Promise<Message | null> {
    // Find the oldest unclaimed user message in this thread.
    const next = await this.prisma.message.findFirst({
      where: { threadId, role: "user", claimed: false },
      orderBy: { createdAt: "asc" },
    });
    if (!next) return null;

    try {
      return await this.prisma.message.update({
        where: { id: next.id, claimed: false },
        data: { claimed: true, claimedAt: this.clock.now(), claimedBy },
      });
    } catch (err: unknown) {
      // Another worker claimed it between our findFirst and update — return null.
      if (isPrismaNotFound(err)) return null;
      throw err;
    }
  }

  async claimNext(
    agentId: string,
    claimedBy: string,
  ): Promise<ClaimNextResult | null> {
    for (let attempt = 0; attempt < CLAIM_NEXT_MAX_ATTEMPTS; attempt++) {
      const outcome = await this.prisma.$transaction(async (tx) => {
        // 1. Pick the thread holding the agent's oldest queued user message,
        //    skipping threads with a reply in flight. Lock that thread row so
        //    a concurrent claimNext (another replica) skips it instead of
        //    claiming the thread's next message in parallel.
        const picked = await tx.$queryRaw<
          { id: string; kind: string | null }[]
        >`
          SELECT t."id", t."kind"
          FROM "Message" m
          JOIN "Thread" t ON t."id" = m."threadId"
          WHERE t."agentId" = ${agentId}
            AND m."role" = 'user'
            AND m."claimed" = false
            AND NOT EXISTS (
              SELECT 1 FROM "Message" f
              WHERE f."threadId" = m."threadId"
                AND f."role" = 'user'
                AND f."claimed" = true
                AND f."repliedAt" IS NULL
            )
          ORDER BY m."createdAt" ASC, m."id" ASC
          LIMIT 1
          FOR UPDATE OF t SKIP LOCKED`;
        const thread = picked[0];
        if (!thread) return { kind: "empty" as const };

        // 2. Re-check under the lock with a fresh statement snapshot: the
        //    pick above may have read a snapshot older than a claim another
        //    caller committed just before we took the lock.
        const inFlight = await tx.message.findFirst({
          where: {
            threadId: thread.id,
            role: "user",
            claimed: true,
            repliedAt: null,
          },
          select: { id: true },
        });
        if (inFlight) return { kind: "retry" as const };

        const next = await tx.message.findFirst({
          where: { threadId: thread.id, role: "user", claimed: false },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { id: true },
        });
        if (!next) return { kind: "retry" as const };

        // 3. Conditional claim — loses cleanly to a per-thread claim() racing
        //    on the same row.
        const updated = await tx.message.updateMany({
          where: { id: next.id, claimed: false },
          data: { claimed: true, claimedAt: this.clock.now(), claimedBy },
        });
        if (updated.count === 0) return { kind: "retry" as const };

        const message = await tx.message.findUniqueOrThrow({
          where: { id: next.id },
        });
        return {
          kind: "claimed" as const,
          result: { message, thread: { id: thread.id, kind: thread.kind } },
        };
      });

      if (outcome.kind === "empty") return null;
      if (outcome.kind === "claimed") return outcome.result;
    }
    return null;
  }

  async heartbeat(
    id: string,
    claimedBy: string,
    phase?: string,
  ): Promise<Message | null> {
    if (phase !== undefined && !PROGRESS_PHASES.includes(phase as never)) {
      throw new BadRequestError(
        `invalid phase: ${phase} (must be one of ${PROGRESS_PHASES.join(", ")})`,
      );
    }

    const data: Prisma.MessageUpdateInput = {
      heartbeatAt: this.clock.now(),
      // progressSeq is a deterministic, clock-skew-free change-detector: under
      // FixedClock, heartbeatAt is byte-identical across two beats, so an
      // incrementing integer is what makes "did this heartbeat land" testable.
      progressSeq: { increment: 1 },
    };
    if (phase !== undefined) data.progressPhase = phase;

    try {
      // Scoped to the current owner of an in-flight claim: only the agent that
      // actually claimed this message, and only while the reply is still
      // outstanding. An unscoped update would let any caller authorized for
      // the thread keep an arbitrary message looking alive.
      return await this.prisma.message.update({
        where: { id, role: "user", claimed: true, repliedAt: null, claimedBy },
        data,
      });
    } catch (err: unknown) {
      // Not found, unclaimed, already replied, or owned by another worker —
      // all surface as P2025.
      if (isPrismaNotFound(err)) return null;
      throw err;
    }
  }

  async reply(
    messageId: string,
    data: {
      body: string;
      tokens?: JsonValue;
      costUsd?: number;
      errorKind?: string | null;
      attachmentFilename?: string;
      attachmentSize?: number;
      attachmentBytes?: Uint8Array;
    },
  ): Promise<{ userMessage: Message; assistantMessage: Message } | null> {
    const userMessage = await this.prisma.message.findUnique({
      where: { id: messageId },
    });
    if (!userMessage) return null;
    if (userMessage.repliedAt !== null) return null;

    const now = this.clock.now();
    // Real wall time for the assistant message and thread bump (not the
    // injectable clock): same instant the DB default would have given.
    const at = new Date();
    // A real transaction, not Promise.all: either both the repliedAt stamp and
    // the assistant message land, or neither does. A partial failure must never
    // leave repliedAt set with no reply to show.
    const [updatedUser, assistant] = await this.prisma.$transaction([
      this.prisma.message.update({
        where: { id: messageId },
        data: { repliedAt: now },
      }),
      this.prisma.message.create({
        data: {
          createdAt: at,
          threadId: userMessage.threadId,
          role: "assistant",
          body: data.body,
          tokens:
            data.tokens !== undefined
              ? (data.tokens as Prisma.InputJsonValue)
              : Prisma.DbNull,
          costUsd: data.costUsd ?? null,
          errorKind: data.errorKind ?? null,
          inReplyToMessageId: messageId,
          attachmentFilename: data.attachmentFilename ?? null,
          attachmentSize: data.attachmentSize ?? null,
          attachmentBytes: data.attachmentBytes
            ? toBytes(data.attachmentBytes)
            : null,
        },
      }),
      this.bumpThreadActivity(userMessage.threadId, at),
    ]);

    return { userMessage: updatedUser, assistantMessage: assistant };
  }

  async requestCancel(id: string): Promise<Message | null> {
    try {
      return await this.prisma.message.update({
        where: { id },
        data: { cancelRequestedAt: this.clock.now() },
      });
    } catch (err: unknown) {
      if (isPrismaNotFound(err)) return null;
      throw err;
    }
  }
}

function keysetWhere(
  cursor: { at: Date | null; id: string },
  op: "lt" | "gt",
): Prisma.MessageWhereInput {
  const at = cursor.at ?? new Date(0);
  return {
    OR: [
      { createdAt: { [op]: at } },
      { createdAt: at, id: { [op]: cursor.id } },
    ],
  };
}

function isPrismaNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code: string }).code === "P2025"
  );
}

/** Convert a Uint8Array (or Buffer) to the exact Uint8Array<ArrayBuffer> type Prisma expects. */
function toBytes(u: Uint8Array): Prisma.Bytes {
  // Ensure we have an owned ArrayBuffer (not SharedArrayBuffer)
  const ab = u.buffer.slice(
    u.byteOffset,
    u.byteOffset + u.byteLength,
  ) as ArrayBuffer;
  return new Uint8Array(ab);
}
