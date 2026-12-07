/**
 * admin/src/audit-route-sweep.ts
 * Audit drift sweep, modeled on the route authentication sweep: every
 * mutating route (POST, PUT, PATCH, DELETE) of the admin API and console apps
 * must be in the audit action map or on the exempt list with a reason.
 *
 * Until coverage is finished, routes not yet mapped are listed in a baseline
 * that may only shrink: a route that is neither mapped, exempt nor in the
 * baseline fails, and a baseline entry that matches no route or is already
 * mapped or exempt fails as stale (so a mapped route must leave the baseline).
 * A map or exempt entry that matches no route fails as stale too, and a map
 * entry naming a path parameter its path does not have fails as invalid.
 */

import {
  type AuditActionEntry,
  type AuditRouteRef,
  auditRouteKey,
  isAuditMutatingMethod,
} from "./audit-middleware.ts";

export interface AuditExemptRoute extends AuditRouteRef {
  reason: string;
}

/** Anything with a Hono-style `routes` list. */
export interface AuditSweepApp {
  routes: ReadonlyArray<AuditRouteRef>;
}

export interface AuditSweepOptions {
  routes: ReadonlyArray<AuditRouteRef>;
  actions: ReadonlyArray<AuditActionEntry>;
  exempt?: ReadonlyArray<AuditExemptRoute>;
  /** `METHOD path` strings of routes not yet mapped; may only shrink. */
  baseline?: ReadonlyArray<string>;
}

export interface AuditInvalidEntry {
  key: string;
  param: string;
}

export interface AuditSweepResult {
  /** Mutating routes neither mapped, exempt nor in the baseline. */
  unmapped: string[];
  /** Map entries that match no route. */
  staleActions: string[];
  /** Exempt entries that match no route. */
  staleExempt: string[];
  /** Baseline entries that match no route, or are mapped or exempt. */
  staleBaseline: string[];
  /** Routes both mapped and exempt. */
  conflicting: string[];
  /** Map entries naming a parameter their path does not have. */
  invalidParams: AuditInvalidEntry[];
  /** Distinct mutating routes checked. */
  checked: number;
}

/** Distinct `METHOD path` keys of the mutating routes in `routes`. */
export function mutatingRouteKeys(
  routes: ReadonlyArray<AuditRouteRef>,
): string[] {
  const keys = new Set<string>();
  for (const r of routes) {
    if (!isAuditMutatingMethod(r.method)) continue;
    keys.add(auditRouteKey(r.method, r.path));
  }
  return [...keys];
}

function pathParamNames(path: string): Set<string> {
  const names = new Set<string>();
  for (const seg of path.split("/")) {
    if (seg.startsWith(":")) {
      names.add(
        seg
          .slice(1)
          .replace(/\{.*\}$/, "")
          .replace(/\?$/, ""),
      );
    }
  }
  return names;
}

export function sweepAuditRoutes(opts: AuditSweepOptions): AuditSweepResult {
  const routeKeys = mutatingRouteKeys(opts.routes);
  const routeSet = new Set(routeKeys);
  const exempt = opts.exempt ?? [];
  const baseline = opts.baseline ?? [];

  const mapped = new Set(
    opts.actions.map((a) => auditRouteKey(a.method, a.path)),
  );
  const exemptKeys = new Set(
    exempt.map((e) => auditRouteKey(e.method, e.path)),
  );
  const baselineKeys = new Set(baseline.map(normalizeKey));

  const unmapped = routeKeys.filter(
    (k) => !mapped.has(k) && !exemptKeys.has(k) && !baselineKeys.has(k),
  );
  const staleActions = [...mapped].filter((k) => !routeSet.has(k));
  const staleExempt = [...exemptKeys].filter((k) => !routeSet.has(k));
  const staleBaseline = [...baselineKeys].filter(
    (k) => !routeSet.has(k) || mapped.has(k) || exemptKeys.has(k),
  );
  const conflicting = [...mapped].filter((k) => exemptKeys.has(k));

  const invalidParams: AuditInvalidEntry[] = [];
  for (const a of opts.actions) {
    const names = pathParamNames(a.path);
    for (const param of [a.targetParam, a.agentParam, a.accountParam]) {
      if (param !== undefined && !names.has(param)) {
        invalidParams.push({ key: auditRouteKey(a.method, a.path), param });
      }
    }
  }

  return {
    unmapped,
    staleActions,
    staleExempt,
    staleBaseline,
    conflicting,
    invalidParams,
    checked: routeKeys.length,
  };
}

function normalizeKey(k: string): string {
  const i = k.indexOf(" ");
  return i < 0 ? k : auditRouteKey(k.slice(0, i), k.slice(i + 1));
}

/** Runs the sweep and throws with an actionable message on any drift. */
export function assertAuditCoverage(opts: AuditSweepOptions): void {
  const r = sweepAuditRoutes(opts);
  const lines: string[] = [];
  const section = (title: string, items: string[]) => {
    if (items.length === 0) return;
    lines.push(title, ...items.map((i) => `  ${i}`));
  };
  section(
    "Mutating routes with no audit action (map them in an audit-actions-*.ts module, or exempt them with a reason):",
    r.unmapped,
  );
  section(
    "Audit action entries that match no route (stale, fix or remove them):",
    r.staleActions,
  );
  section(
    "Audit exempt entries that match no route (stale, remove them):",
    r.staleExempt,
  );
  section(
    "Audit baseline entries that match no route or are already mapped or exempt (remove them; the baseline may only shrink):",
    r.staleBaseline,
  );
  section("Routes both mapped and exempt:", r.conflicting);
  section(
    "Audit action entries naming a path parameter their path does not have:",
    r.invalidParams.map((p) => `${p.key} (${p.param})`),
  );
  if (lines.length > 0) throw new Error(lines.join("\n"));
}
