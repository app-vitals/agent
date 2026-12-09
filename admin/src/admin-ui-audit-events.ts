/**
 * admin/src/admin-ui-audit-events.ts
 * GET /admin/audit-events: platform-admin audit trail viewer. Admin only (403
 * otherwise). Same filters as GET /audit-events; a read that never records an
 * audit event.
 */

import type { Context, Hono, MiddlewareHandler } from "hono";
import type { AdminUIEnv } from "./admin-ui.ts";
import {
  ADMIN_AUDIT_EVENTS_PATH,
  type AuditEventsFilterValues,
  renderAuditEventsPage,
} from "./admin-ui-audit-events-pages.ts";
import type { SettingsNav } from "./admin-ui-settings-layout.ts";
import {
  AUDIT_EVENTS_MAX_LIMIT,
  type AuditEventReader,
  type ListAuditEventsOptions,
} from "./audit-events.ts";
import { BadRequestError } from "./errors.ts";

export interface AdminAuditEventsRouteDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  reader: Pick<AuditEventReader, "list">;
  /** Settings sidebar nav. */
  settingsNav?: SettingsNav;
  /**
   * Navbar account selection when the URL has no explicit `account` /
   * `accountId`: the selected account id, or undefined for all accounts.
   */
  defaultAccountId?: (c: Context<AdminUIEnv>) => Promise<string | undefined>;
  html: (content: string, opts?: { status?: number }) => Response;
}

const OUTCOMES = new Set(["success", "denied", "failed"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseDate(raw: string, label: string): Date {
  const d = new Date(`${raw}T00:00:00Z`);
  if (!DATE_RE.test(raw) || Number.isNaN(d.getTime())) {
    throw new BadRequestError(`${label} must be a date (YYYY-MM-DD).`);
  }
  // new Date rolls 2026-02-31 over; reject anything that does not round-trip.
  if (d.toISOString().slice(0, 10) !== raw) {
    throw new BadRequestError(`${label} must be a valid date.`);
  }
  return d;
}

function parseQuery(get: (name: string) => string | undefined): {
  filters: AuditEventsFilterValues;
  query: ListAuditEventsOptions;
} {
  const val = (name: string) => get(name)?.trim() || undefined;
  const filters: AuditEventsFilterValues = {};
  const query: ListAuditEventsOptions = {};
  for (const k of ["agentId", "accountId", "actorName", "action"] as const) {
    const v = val(k);
    if (v) {
      filters[k] = v;
      query[k] = v;
    }
  }
  const outcome = val("outcome");
  if (outcome) {
    filters.outcome = outcome;
    if (!OUTCOMES.has(outcome)) {
      throw new BadRequestError("Outcome must be success, denied or failed.");
    }
    query.outcome = outcome;
  }
  const from = val("from");
  if (from) {
    filters.from = from;
    query.from = parseDate(from, "From");
  }
  const to = val("to");
  if (to) {
    filters.to = to;
    query.to = parseDate(to, "To");
  }
  const limit = val("limit");
  if (limit) {
    filters.limit = limit;
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > AUDIT_EVENTS_MAX_LIMIT) {
      throw new BadRequestError(
        `Limit must be an integer from 1 to ${AUDIT_EVENTS_MAX_LIMIT}.`,
      );
    }
    query.limit = n;
  }
  const cursor = val("cursor");
  if (cursor) query.cursor = cursor;
  return { filters, query };
}

export function registerAdminAuditEventsRoutes(
  app: Hono<AdminUIEnv>,
  deps: AdminAuditEventsRouteDeps,
): void {
  const requireAdmin: MiddlewareHandler<AdminUIEnv> = async (c, next) =>
    c.var.isAdmin === true
      ? next()
      : new Response("Forbidden", { status: 403 });

  app.get(
    ADMIN_AUDIT_EVENTS_PATH,
    deps.requireAuth,
    requireAdmin,
    async (c) => {
      const nav = deps.settingsNav ? { nav: deps.settingsNav } : {};
      let parsed: ReturnType<typeof parseQuery>;
      // An explicit `account` / `accountId` (even empty = all accounts) wins
      // over the navbar selection.
      const explicitAccount =
        c.req.query("account") ?? c.req.query("accountId");
      const allAccounts =
        explicitAccount !== undefined && !explicitAccount.trim();
      try {
        parsed = parseQuery((name) =>
          name === "accountId" ? explicitAccount : c.req.query(name),
        );
        if (explicitAccount === undefined && deps.defaultAccountId) {
          const selected = await deps.defaultAccountId(c);
          if (selected) {
            parsed.filters.accountId = selected;
            parsed.query.accountId = selected;
          }
        }
      } catch (err) {
        if (!(err instanceof BadRequestError)) throw err;
        return deps.html(
          renderAuditEventsPage({
            userEmail: c.var.userEmail,
            events: [],
            filters: {},
            nextCursor: null,
            error: err.message,
            ...nav,
          }),
          { status: 400 },
        );
      }
      try {
        const page = await deps.reader.list(parsed.query);
        return deps.html(
          renderAuditEventsPage({
            userEmail: c.var.userEmail,
            events: page.events,
            filters: parsed.filters,
            nextCursor: page.nextCursor,
            ...(allAccounts ? { allAccounts } : {}),
            ...nav,
          }),
        );
      } catch (err) {
        if (!(err instanceof BadRequestError)) throw err;
        return deps.html(
          renderAuditEventsPage({
            userEmail: c.var.userEmail,
            events: [],
            filters: parsed.filters,
            nextCursor: null,
            error: err.message,
            ...nav,
          }),
          { status: 400 },
        );
      }
    },
  );
}
