/**
 * chat/src/thread-service.ts
 * ThreadService — CRUD for conversation threads.
 */

import { type Clock, SystemClock } from "./clock.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { BadRequestError } from "./errors.ts";
import type { Prisma } from "../prisma/client/client.ts";
import type { PrismaClient, Thread } from "./index.ts";

export type { Thread };

export interface ThreadStats {
  messageCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
}

export interface ThreadListFilter {
  agentId?: string;
  memberId?: string;
  limit?: number;
  offset?: number;
  /**
   * "updated" (default): updatedAt desc, id desc, offset paging. "activity":
   * lastActivityAt desc (nulls last), id desc, with keyset cursor paging.
   */
  order?: "updated" | "activity";
  /** Case-insensitive title substring match, evaluated in the database. */
  q?: string;
  /** Only threads with lastActivityAt at or after this time. */
  activitySince?: Date;
  /** Opaque cursor from a previous order=activity page's nextCursor. */
  cursor?: string;
  /**
   * Archived threads: "exclude" (default) leaves them out, "include" lists
   * them with the rest, "only" lists archived threads alone.
   */
  archived?: ThreadArchivedFilter;
}

export type ThreadArchivedFilter = "exclude" | "include" | "only";

export const THREAD_ARCHIVED_FILTERS: readonly ThreadArchivedFilter[] = [
  "exclude",
  "include",
  "only",
];

/**
 * Outcome of archive(): "busy" means the thread has a queued or working user
 * message and was left as it is (an archived thread is never claimed, so the
 * message would be stranded).
 */
export interface ThreadArchiveResult {
  status: "archived" | "busy" | "not_found";
  thread: Thread | null;
}

export interface ThreadListResult {
  threads: Thread[];
  total: number;
  /**
   * Cursor for the next page, or null on the last page. Present only when
   * order=activity (or a cursor) was requested.
   */
  nextCursor?: string | null;
}

export interface ThreadServiceLike {
  create(data: {
    agentId: string;
    memberId?: string;
    title?: string;
    kind?: string;
    askFromAgentId?: string;
    askDepth?: number;
    /** Admin-only: who started the thread and through which surface. */
    createdByEmail?: string;
    origin?: string;
  }): Promise<Thread>;

  findById(id: string): Promise<Thread | null>;

  list(filter?: ThreadListFilter): Promise<ThreadListResult>;

  update(
    id: string,
    data: { title?: string | null; memberId?: string | null },
  ): Promise<Thread | null>;

  delete(id: string): Promise<Thread | null>;

  /**
   * Archive a thread unless it has a queued or working user message.
   * Archiving an archived thread keeps its original archivedAt.
   */
  archive(id: string): Promise<ThreadArchiveResult>;

  /** Clear archivedAt. Returns null when the thread does not exist. */
  unarchive(id: string): Promise<Thread | null>;

  getStats(thread: Thread): Promise<ThreadStats>;
}

export class ThreadService implements ThreadServiceLike {
  constructor(
    private prisma: PrismaClient,
    private clock: Clock = SystemClock(),
  ) {}

  async create(data: {
    agentId: string;
    memberId?: string;
    title?: string;
    kind?: string;
    askFromAgentId?: string;
    askDepth?: number;
    createdByEmail?: string;
    origin?: string;
  }): Promise<Thread> {
    return this.prisma.thread.create({
      data: {
        agentId: data.agentId,
        memberId: data.memberId ?? null,
        title: data.title ?? null,
        kind: data.kind ?? null,
        askFromAgentId: data.askFromAgentId ?? null,
        askDepth: data.askDepth ?? null,
        createdByEmail: data.createdByEmail ?? null,
        origin: data.origin ?? null,
      },
    });
  }

  async findById(id: string): Promise<Thread | null> {
    return this.prisma.thread.findUnique({ where: { id } });
  }

  async list(filter: ThreadListFilter = {}): Promise<ThreadListResult> {
    const where: Prisma.ThreadWhereInput = {};
    if (filter.agentId !== undefined) where.agentId = filter.agentId;
    if (filter.memberId !== undefined) where.memberId = filter.memberId;
    if (filter.q !== undefined && filter.q !== "") {
      where.title = { contains: filter.q, mode: "insensitive" };
    }
    if (filter.activitySince !== undefined) {
      where.lastActivityAt = { gte: filter.activitySince };
    }
    const archived = filter.archived ?? "exclude";
    if (archived === "exclude") where.archivedAt = null;
    if (archived === "only") where.archivedAt = { not: null };

    const limit = Math.min(filter.limit ?? 50, 200);
    const offset = filter.offset ?? 0;

    if (filter.order !== "activity") {
      if (filter.cursor !== undefined) {
        throw new BadRequestError("cursor requires order=activity");
      }
      const [threads, total] = await Promise.all([
        this.prisma.thread.findMany({
          where,
          // id breaks updatedAt ties so offset pages never repeat or skip rows.
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          take: limit,
          skip: offset,
        }),
        this.prisma.thread.count({ where }),
      ]);
      return { threads, total };
    }

    const pageWhere: Prisma.ThreadWhereInput =
      filter.cursor !== undefined
        ? { AND: [where, keysetWhere(decodeCursor(filter.cursor))] }
        : where;
    const [rows, total] = await Promise.all([
      this.prisma.thread.findMany({
        where: pageWhere,
        orderBy: [
          { lastActivityAt: { sort: "desc", nulls: "last" } },
          { id: "desc" },
        ],
        take: limit + 1,
        skip: filter.cursor !== undefined ? 0 : offset,
      }),
      this.prisma.thread.count({ where }),
    ]);
    const threads = rows.slice(0, limit);
    const last = threads[threads.length - 1];
    const nextCursor =
      rows.length > limit && last
        ? encodeCursor(last.lastActivityAt, last.id)
        : null;
    return { threads, total, nextCursor };
  }

  async update(
    id: string,
    data: { title?: string | null; memberId?: string | null },
  ): Promise<Thread | null> {
    try {
      return await this.prisma.thread.update({
        where: { id },
        data: {
          ...(data.title !== undefined ? { title: data.title } : {}),
          ...(data.memberId !== undefined ? { memberId: data.memberId } : {}),
          updatedAt: this.clock.now(),
        },
      });
    } catch (err: unknown) {
      if (isPrismaNotFound(err)) return null;
      throw err;
    }
  }

  async delete(id: string): Promise<Thread | null> {
    try {
      return await this.prisma.thread.delete({ where: { id } });
    } catch (err: unknown) {
      if (isPrismaNotFound(err)) return null;
      throw err;
    }
  }

  async archive(id: string): Promise<ThreadArchiveResult> {
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      // Lock the row first so the conditional update below runs on a fresh
      // snapshot that sees any send committed before the lock was granted; a
      // send that starts later waits on the lock and then unarchives.
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "Thread" WHERE "id" = ${id} FOR UPDATE`;
      if (locked.length === 0) return { status: "not_found", thread: null };
      const eligible = await tx.thread.findFirst({
        where: { id, archivedAt: null, messages: { none: BUSY_MESSAGE } },
        select: { id: true },
      });
      const updated = eligible ? await setArchivedAt(tx, [id], now) : 0;
      const thread = await tx.thread.findUnique({ where: { id } });
      if (updated === 0 && thread?.archivedAt === null) {
        return { status: "busy", thread };
      }
      return { status: "archived", thread };
    });
  }

  async unarchive(id: string): Promise<Thread | null> {
    const updated = await setArchivedAt(this.prisma, [id], null);
    if (updated === 0) return null;
    return this.prisma.thread.findUnique({ where: { id } });
  }

  async getStats(thread: Thread): Promise<ThreadStats> {
    const threadId = thread.id;

    const agg = await this.prisma.message.aggregate({
      where: { threadId },
      _count: { id: true },
      _sum: { costUsd: true },
    });

    // tokens is a JSON blob — can't aggregate in SQL, so sum in JS.
    // NOTE: this loads every message's token blob into memory. For
    // admin-only usage the volume is acceptable, but callers should be
    // aware that threads with thousands of messages will incur proportional
    // memory overhead here.
    const tokenRows = await this.prisma.message.findMany({
      where: { threadId },
      select: { tokens: true },
    });

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    for (const row of tokenRows) {
      const t = row.tokens as {
        input_tokens?: number;
        output_tokens?: number;
      } | null;
      if (t && typeof t === "object") {
        totalInputTokens += t.input_tokens ?? 0;
        totalOutputTokens += t.output_tokens ?? 0;
      }
    }

    return {
      messageCount: agg._count.id,
      totalInputTokens,
      totalOutputTokens,
      totalCostUsd: agg._sum.costUsd ?? 0,
    };
  }
}

/**
 * A user message that is queued (unclaimed) or being worked (claimed, not yet
 * answered). A thread holding one is never archived.
 */
/**
 * Set or clear archivedAt on the given threads by raw SQL so Prisma's
 * @updatedAt is not bumped: archiving is not an edit, and an unarchived thread
 * must not jump to the top of the default updatedAt-desc list. ISO string cast
 * to a UTC timestamp, as in bumpActivity (message-service.ts). Returns the
 * number of rows updated.
 */
export function setArchivedAt(
  db: Pick<PrismaClient, "$executeRaw">,
  ids: string[],
  at: Date | null,
): Promise<number> {
  if (ids.length === 0) return Promise.resolve(0);
  if (at === null) {
    return db.$executeRaw`UPDATE "Thread" SET "archivedAt" = NULL WHERE "id" = ANY(${ids})`;
  }
  const iso = at.toISOString();
  return db.$executeRaw`UPDATE "Thread" SET "archivedAt" = (${iso}::timestamptz AT TIME ZONE 'UTC') WHERE "id" = ANY(${ids})`;
}

export const BUSY_MESSAGE: Prisma.MessageWhereInput = {
  role: "user",
  OR: [{ claimed: false }, { claimed: true, repliedAt: null }],
};

/** Rows strictly after the cursor in (lastActivityAt desc nulls last, id desc). */
function keysetWhere(cursor: {
  at: Date | null;
  id: string;
}): Prisma.ThreadWhereInput {
  if (cursor.at === null) {
    return { lastActivityAt: null, id: { lt: cursor.id } };
  }
  return {
    OR: [
      { lastActivityAt: { lt: cursor.at } },
      { lastActivityAt: cursor.at, id: { lt: cursor.id } },
      { lastActivityAt: null },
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
