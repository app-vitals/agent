/**
 * admin/src/audit-events-api.ts
 * GET /audit-events: platform-admin-only read of the admin audit trail.
 * Filters (agentId, accountId, actorName, action, outcome, from, to), newest
 * first, cursor pagination with a capped page size. Admin (cookie session or
 * scope "*" key) only: platform readers, agent keys and tokens and member
 * sessions get 403, no credentials 401. A read; it never records an event.
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import type { IsAdminSession } from "./admin-session.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import {
  type AdminApiKey,
  type AdminAuthEnv,
  createAdminAuthFactory,
} from "./api-auth.ts";
import type { AuditEventReader } from "./audit-events.ts";
import { ApiError, ForbiddenError } from "./errors.ts";
import {
  AuditEventsListResponseSchema,
  ErrorSchema,
  ListAuditEventsQuerySchema,
} from "./openapi-schemas.ts";

interface AuditEventsApiDeps {
  reader: Pick<AuditEventReader, "list">;
  sessionSecret: string;
  adminApiKeys?: Map<string, AdminApiKey>;
  /** Re-derives the session admin flag from the allow-list per request. */
  isAdminSession?: IsAdminSession;
  agentTokenService: Pick<AgentTokenService, "validate">;
}

const jsonError = { content: { "application/json": { schema: ErrorSchema } } };

const listAuditEventsRoute = createRoute({
  method: "get",
  path: "/audit-events",
  tags: ["audit-events"],
  summary: "List admin audit events",
  description:
    "Platform-admin only (admin session or `*` key); platform readers, agent keys and tokens and member sessions get 403. Newest first, filtered by agentId, accountId, actorName, action, outcome and a createdAt range (from inclusive, to exclusive). Cursor pagination: pass the previous page's nextCursor as `cursor`; `limit` defaults to 50 and is capped at 200. An unknown query parameter or an invalid cursor is a 400. A read: it never writes an audit event.",
  request: { query: ListAuditEventsQuerySchema },
  responses: {
    200: {
      description: "A page of audit events",
      content: {
        "application/json": { schema: AuditEventsListResponseSchema },
      },
    },
    400: { description: "Bad request", ...jsonError },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden (not a platform admin)", ...jsonError },
  },
});

export function createAuditEventsApp(
  deps: AuditEventsApiDeps,
): OpenAPIHono<AdminAuthEnv> {
  const app = new OpenAPIHono<AdminAuthEnv>({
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
    if (err instanceof ApiError && err.statusCode < 500) {
      return c.json({ error: err.message }, err.statusCode as 400 | 401 | 403);
    }
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message }, err.status as 400 | 415);
    }
    console.error("[audit-events-api] unhandled error:", err);
    return c.json({ error: "Internal server error" }, 500);
  });

  // "/audit-events/*" also matches the bare "/audit-events" path in Hono.
  app.use(
    "/audit-events/*",
    createAdminAuthFactory({
      sessionSecret: deps.sessionSecret,
      agentTokenService: deps.agentTokenService,
      adminApiKeys: deps.adminApiKeys,
      isAdminSession: deps.isAdminSession,
    })(),
  );

  app.openapi(listAuditEventsRoute, async (c) => {
    if (c.get("isAdmin") !== true) {
      throw new ForbiddenError("Admin access required");
    }
    const { from, to, ...rest } = c.req.valid("query");
    const page = await deps.reader.list({
      ...rest,
      ...(from ? { from: new Date(from) } : {}),
      ...(to ? { to: new Date(to) } : {}),
    });
    return c.json(
      {
        events: page.events.map((e) => ({
          ...e,
          createdAt: e.createdAt.toISOString(),
          actorKind: e.actorKind as
            | "admin"
            | "platform-read"
            | "platform-ops"
            | "agent"
            | "session"
            | "system",
          outcome: e.outcome as "success" | "denied" | "failed",
        })),
        nextCursor: page.nextCursor,
      },
      200,
    );
  });

  return app;
}
