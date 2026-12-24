/**
 * chat/src/routes/threads.ts
 * Thread CRUD routes.
 *
 * Routes:
 *   GET    /threads         list (scoped to agentId for agent tokens)
 *   POST   /threads         create
 *   POST   /threads/claim-next  claim the oldest queued message across threads
 *   GET    /threads/:id     get
 *   PATCH  /threads/:id     update title / memberId
 *   DELETE /threads/:id     delete
 *
 * Agent token: all operations are scoped to threads owned by that agentId.
 * Admin token: full access; can filter by ?agentId or ?memberId.
 */

import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { ChatAuthEnv } from "../auth.ts";
import { BadRequestError, ForbiddenError, NotFoundError } from "../errors.ts";
import type { MessageServiceLike } from "../message-service.ts";
import {
  ClaimNextResponseSchema,
  ErrorSchema,
  ThreadSchema,
  ThreadStatsSchema,
} from "../openapi-schemas.ts";
import type { ThreadServiceLike } from "../thread-service.ts";
import {
  parseIntParam,
  readAuthorship,
  THREAD_CREATOR_FIELDS,
  toApiMessage,
} from "./utils.ts";

// ─── Extra schemas for thread routes ──────────────────────────────────────────

const ThreadListQuerySchema = z.object({
  limit: z.string().optional().openapi({ example: "50" }),
  offset: z.string().optional().openapi({ example: "0" }),
  agentId: z.string().optional().openapi({ example: "agent-id-123" }),
  memberId: z.string().optional().openapi({ example: "member-id-123" }),
  order: z
    .enum(["updated", "activity"])
    .optional()
    .openapi({ example: "activity" }),
  q: z.string().optional().openapi({ example: "deploy" }),
  activitySince: z
    .string()
    .optional()
    .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  cursor: z
    .string()
    .optional()
    .openapi({ example: "eyJ0IjpudWxsLCJpZCI6IngifQ" }),
});

const ThreadListResponseSchema = z
  .object({
    threads: z.array(ThreadSchema),
    total: z.number().int().openapi({ example: 10 }),
    limit: z.number().int().openapi({ example: 50 }),
    offset: z.number().int().openapi({ example: 0 }),
    nextCursor: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "eyJ0IjpudWxsLCJpZCI6IngifQ" }),
  })
  .openapi("ThreadListResponse");

const CreateThreadBodySchema = z
  .object({
    agentId: z.string().openapi({ example: "agent-id-123" }),
    memberId: z.string().optional().openapi({ example: "member-id-123" }),
    title: z.string().optional().openapi({ example: "Deployment question" }),
    kind: z.string().optional().openapi({ example: "ask" }),
    askFromAgentId: z.string().optional().openapi({ example: "agent-id-456" }),
    askDepth: z.number().int().optional().openapi({ example: 1 }),
    createdByEmail: z.string().optional().openapi({
      description: "Admin-only: email of the person who started the thread.",
      example: "sam@example.com",
    }),
    origin: z.enum(["console", "mcp"]).optional().openapi({
      description: "Admin-only: the surface the thread was started through.",
      example: "mcp",
    }),
  })
  .openapi("CreateThreadBody");

const UpdateThreadBodySchema = z
  .object({
    title: z.string().nullable().optional().openapi({ example: "New title" }),
    memberId: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "member-id-123" }),
  })
  .openapi("UpdateThreadBody");

const ThreadIdParamSchema = z.object({
  id: z.string().openapi({ example: "clxthread123456" }),
});

/** Admin-only, create-time-only fields. */
const ASK_FIELDS = ["kind", "askFromAgentId", "askDepth"] as const;

// ─── Route definitions ────────────────────────────────────────────────────────

const listThreadsRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["threads"],
  summary: "List threads (scoped to agentId for agent tokens)",
  description:
    "Agent tokens are forced to their own agentId regardless of the `agentId` query param; only admin tokens may filter by an arbitrary `agentId` or `memberId`. `limit` defaults to 50 (capped at 200), `offset` defaults to 0. Returns threads ordered by `updatedAt` descending. Optional `q` (case-insensitive title substring) and `activitySince` (ISO time; threads whose `lastActivityAt` is at or after it) filter the list. `order=activity` sorts by `lastActivityAt` descending (threads without one last, ties by id descending) and returns `nextCursor` (null on the last page); pass it back as `cursor` for a keyset page that does not shift when activity changes between pages (`offset` is ignored with a cursor; `cursor` without `order=activity` is a 400). A thread that gains activity mid-listing is returned at most once. Responses to calls using any of these parameters include `lastActivityAt` on each thread; without them the response is unchanged.",
  security: [{ bearerAuth: [] }],
  request: {
    query: ThreadListQuerySchema,
  },
  responses: {
    200: {
      description: "List of threads with total count",
      content: { "application/json": { schema: ThreadListResponseSchema } },
    },
  },
});

const createThreadRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["threads"],
  summary: "Create a thread",
  description:
    'Body: `{ agentId: string, memberId?: string, title?: string, kind?: "ask", askFromAgentId?: string, askDepth?: number }`. `agentId` is required — returns 400 if missing. Agent tokens may only create threads for their own agentId; a mismatched agentId returns 403. `kind`, `askFromAgentId` and `askDepth` are admin-only — an agent token sending any of them returns 403. `createdByEmail` and `origin` (`"console"` or `"mcp"`) are admin-only too — an agent token sending either returns 403 and no thread is created; an unknown `origin` returns 400. Returns 201 with the created thread.',
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: false,
      content: { "application/json": { schema: CreateThreadBodySchema } },
    },
  },
  responses: {
    201: {
      description: "Created thread",
      content: { "application/json": { schema: ThreadSchema } },
    },
    400: {
      description: "Bad request — agentId is required",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description:
        "Forbidden — agent token may only create threads for itself, and may not set kind/askFromAgentId/askDepth/createdByEmail/origin",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const ClaimNextQuerySchema = z.object({
  agentId: z.string().optional().openapi({ example: "agent-id-123" }),
});

const claimNextRoute = createRoute({
  method: "post",
  path: "/claim-next",
  tags: ["threads"],
  summary: "Claim the oldest queued user message across the agent's threads",
  description:
    'The agent chat poll loop\'s queue call. Atomically claims the oldest unclaimed `role: "user"` message across every thread the agent owns (not only its 50 most recently updated), skipping any thread that already has a claimed, unanswered user message — so one thread\'s queue is answered in order and never concurrently, while other threads keep moving. Agent tokens always claim for their own agentId (the `agentId` query param is ignored) and `claimedBy` is that agentId; admin tokens must pass `?agentId=` (400 otherwise) and claim as `"admin"`. Safe under concurrent callers: the candidate thread row is locked with `FOR UPDATE SKIP LOCKED` and the message is claimed with a conditional update (`WHERE claimed = false`), retried on a lost race, so two replicas never receive the same message. Returns 200 with `{ message, thread: { id, kind } }`, or 204 with no body when nothing is queued. A 404 means the chat service predates this route — callers fall back to `GET /threads` + `POST /threads/:threadId/messages/claim`.',
  security: [{ bearerAuth: [] }],
  request: {
    query: ClaimNextQuerySchema,
  },
  responses: {
    200: {
      description: "Claimed message and the thread it belongs to",
      content: { "application/json": { schema: ClaimNextResponseSchema } },
    },
    204: {
      description: "No queued user message for the agent",
    },
    400: {
      description: "Bad request — admin tokens must pass agentId",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const getThreadStatsRoute = createRoute({
  method: "get",
  path: "/:id/stats",
  tags: ["threads"],
  summary: "Get aggregated stats for a thread",
  description:
    "Returns `messageCount`, `totalInputTokens`, `totalOutputTokens`, and `totalCostUsd` for the thread. `messageCount` and `totalCostUsd` are computed via a SQL aggregate, but token totals are summed in application code from each message's `tokens` JSON blob — Postgres can't aggregate inside a JSON column, so every message in the thread is loaded into memory to compute this. Acceptable for admin-only usage today, but threads with very large message counts incur proportional memory overhead. 403 if an agent token doesn't own the thread; 404 if the thread doesn't exist.",
  security: [{ bearerAuth: [] }],
  request: {
    params: ThreadIdParamSchema,
  },
  responses: {
    200: {
      description: "Aggregated thread stats",
      content: { "application/json": { schema: ThreadStatsSchema } },
    },
    403: {
      description: "Forbidden — agent token may not access this thread",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Thread not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const getThreadRoute = createRoute({
  method: "get",
  path: "/:id",
  tags: ["threads"],
  summary: "Get a thread by id",
  description:
    "Agent tokens are scoped to threads where `thread.agentId` matches their own agentId — a mismatched thread returns 403. Returns 404 if the thread doesn't exist, otherwise the thread with 200.",
  security: [{ bearerAuth: [] }],
  request: {
    params: ThreadIdParamSchema,
  },
  responses: {
    200: {
      description: "Thread",
      content: { "application/json": { schema: ThreadSchema } },
    },
    403: {
      description: "Forbidden — agent token may not access this thread",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Thread not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const updateThreadRoute = createRoute({
  method: "patch",
  path: "/:id",
  tags: ["threads"],
  summary: "Update thread title and/or memberId",
  description:
    "Body: `{ title?: string | null, memberId?: string | null }`. `kind`, `askFromAgentId`, `askDepth`, `createdByEmail` and `origin` are immutable — sending any of them returns 400. 403 if an agent token doesn't own the thread; 404 if not found. Returns the updated thread with 200.",
  security: [{ bearerAuth: [] }],
  request: {
    params: ThreadIdParamSchema,
    body: {
      required: false,
      content: { "application/json": { schema: UpdateThreadBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Updated thread",
      content: { "application/json": { schema: ThreadSchema } },
    },
    400: {
      description:
        "Bad request — kind/askFromAgentId/askDepth/createdByEmail/origin are immutable",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden — agent token may not access this thread",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Thread not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const deleteThreadRoute = createRoute({
  method: "delete",
  path: "/:id",
  tags: ["threads"],
  summary: "Delete a thread",
  description:
    "Cascades to all messages in the thread (`onDelete: Cascade` in the schema) — this is not soft-delete. 403 if an agent token doesn't own the thread; 404 if not found. Otherwise returns the deleted thread with 200.",
  security: [{ bearerAuth: [] }],
  request: {
    params: ThreadIdParamSchema,
  },
  responses: {
    200: {
      description: "Deleted thread",
      content: { "application/json": { schema: ThreadSchema } },
    },
    403: {
      description: "Forbidden — agent token may not access this thread",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Thread not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createThreadsRoutes(
  threadService: ThreadServiceLike,
  messageService?: MessageServiceLike,
): OpenAPIHono<ChatAuthEnv> {
  const app = new OpenAPIHono<ChatAuthEnv>();

  // ─── Claim next (queue API) ────────────────────────────────────────────────
  // Static path registered before every /:id route so "claim-next" is never
  // read as a thread id.
  if (messageService) {
    // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
    app.openapi(claimNextRoute, async (c): Promise<any> => {
      const callerAgentId = c.get("agentId");
      const agentId = callerAgentId ?? c.req.query("agentId");
      if (!agentId) throw new BadRequestError("agentId is required");
      const claimedBy = callerAgentId ?? "admin";

      const claimed = await messageService.claimNext(agentId, claimedBy);
      if (!claimed) return c.body(null, 204);
      return c.json(
        { message: toApiMessage(claimed.message), thread: claimed.thread },
        200,
      );
    });
  }

  // ─── List ──────────────────────────────────────────────────────────────────
  app.openapi(listThreadsRoute, async (c) => {
    const callerAgentId = c.get("agentId");
    const limit = parseIntParam(c.req.query("limit"), 50);
    const offset = parseIntParam(c.req.query("offset"), 0);

    // Agent tokens are restricted to their own threads.
    const agentId =
      callerAgentId !== null
        ? callerAgentId
        : (c.req.query("agentId") ?? undefined);
    const memberId = c.req.query("memberId") ?? undefined;

    const orderRaw = c.req.query("order");
    if (
      orderRaw !== undefined &&
      orderRaw !== "updated" &&
      orderRaw !== "activity"
    ) {
      throw new BadRequestError('order must be "updated" or "activity"');
    }
    const q = c.req.query("q") || undefined;
    const sinceRaw = c.req.query("activitySince");
    let activitySince: Date | undefined;
    if (sinceRaw !== undefined) {
      activitySince = new Date(sinceRaw);
      if (Number.isNaN(activitySince.getTime())) {
        throw new BadRequestError("activitySince must be an ISO timestamp");
      }
    }
    const cursor = c.req.query("cursor") || undefined;
    const extended =
      orderRaw !== undefined ||
      q !== undefined ||
      activitySince !== undefined ||
      cursor !== undefined;

    const result = await threadService.list({
      agentId,
      memberId,
      limit,
      offset,
      order: orderRaw,
      q,
      activitySince,
      cursor,
    });
    if (!extended) {
      return c.json(
        {
          threads: result.threads.map(withoutActivity),
          total: result.total,
          limit,
          offset,
        },
        200,
      );
    }
    return c.json(
      {
        threads: result.threads,
        total: result.total,
        limit,
        offset,
        ...(result.nextCursor !== undefined
          ? { nextCursor: result.nextCursor }
          : {}),
      },
      200,
    );
  });

  // ─── Create ────────────────────────────────────────────────────────────────
  app.openapi(createThreadRoute, async (c) => {
    const callerAgentId = c.get("agentId");

    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      // empty body → fall through to validation below
    }

    const agentId = typeof body.agentId === "string" ? body.agentId : undefined;
    if (!agentId) throw new BadRequestError("agentId is required");

    // Agent tokens can only create threads for themselves.
    if (callerAgentId !== null && callerAgentId !== agentId) {
      throw new ForbiddenError(
        "agent token may only create threads for its own agentId",
      );
    }

    if (callerAgentId !== null && ASK_FIELDS.some((k) => k in body)) {
      throw new ForbiddenError("kind is admin-only");
    }

    if (body.kind !== undefined && body.kind !== "ask") {
      throw new BadRequestError('kind must be "ask"');
    }

    // Admin-only creator fields — an agent token setting any is refused.
    const creator = readAuthorship(body, THREAD_CREATOR_FIELDS, callerAgentId);

    const memberId =
      typeof body.memberId === "string" ? body.memberId : undefined;
    const title = typeof body.title === "string" ? body.title : undefined;
    const kind = typeof body.kind === "string" ? body.kind : undefined;
    const askFromAgentId =
      typeof body.askFromAgentId === "string" ? body.askFromAgentId : undefined;
    const askDepth =
      typeof body.askDepth === "number" && Number.isInteger(body.askDepth)
        ? body.askDepth
        : undefined;

    const thread = await threadService.create({
      agentId,
      memberId,
      title,
      kind,
      askFromAgentId,
      askDepth,
      createdByEmail: creator.createdByEmail,
      origin: creator.origin,
    });
    return c.json(withoutActivity(thread), 201);
  });

  // ─── Stats ─────────────────────────────────────────────────────────────────
  app.openapi(getThreadStatsRoute, async (c) => {
    const thread = await threadService.findById(c.req.param("id"));
    if (!thread) throw new NotFoundError("thread not found");
    enforceAgentScope(c.get("agentId"), thread.agentId);
    const stats = await threadService.getStats(thread);
    return c.json(stats, 200);
  });

  // ─── Get ───────────────────────────────────────────────────────────────────
  app.openapi(getThreadRoute, async (c) => {
    const thread = await threadService.findById(c.req.param("id"));
    if (!thread) throw new NotFoundError("thread not found");
    enforceAgentScope(c.get("agentId"), thread.agentId);
    return c.json(withoutActivity(thread), 200);
  });

  // ─── Update ────────────────────────────────────────────────────────────────
  app.openapi(updateThreadRoute, async (c) => {
    const thread = await threadService.findById(c.req.param("id"));
    if (!thread) throw new NotFoundError("thread not found");
    enforceAgentScope(c.get("agentId"), thread.agentId);

    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      // empty body → no-op update
    }

    if (ASK_FIELDS.some((k) => k in body)) {
      throw new BadRequestError(
        "kind, askFromAgentId and askDepth cannot be changed",
      );
    }
    if (THREAD_CREATOR_FIELDS.some((k) => k in body)) {
      throw new BadRequestError("createdByEmail and origin cannot be changed");
    }

    const title = "title" in body ? (body.title as string | null) : undefined;
    const memberId =
      "memberId" in body ? (body.memberId as string | null) : undefined;

    const updated = await threadService.update(c.req.param("id"), {
      title,
      memberId,
    });
    if (!updated) throw new NotFoundError("thread not found");
    return c.json(withoutActivity(updated), 200);
  });

  // ─── Delete ────────────────────────────────────────────────────────────────
  app.openapi(deleteThreadRoute, async (c) => {
    const thread = await threadService.findById(c.req.param("id"));
    if (!thread) throw new NotFoundError("thread not found");
    enforceAgentScope(c.get("agentId"), thread.agentId);

    const deleted = await threadService.delete(c.req.param("id"));
    if (!deleted) throw new NotFoundError("thread not found");
    return c.json(withoutActivity(deleted), 200);
  });

  return app;
}

/**
 * lastActivityAt is only part of the response when a caller opts in via the
 * list's new parameters; every other body stays identical to the pre-column
 * shape.
 */
function withoutActivity<T extends object>(
  thread: T,
): Omit<T, "lastActivityAt"> {
  const { lastActivityAt: _a, ...rest } = thread as T & {
    lastActivityAt?: unknown;
  };
  return rest;
}

function enforceAgentScope(
  callerAgentId: string | null,
  threadAgentId: string,
): void {
  if (callerAgentId !== null && callerAgentId !== threadAgentId) {
    throw new ForbiddenError("agent token may not access this thread");
  }
}
