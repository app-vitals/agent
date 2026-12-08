import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { AuditActionEntry } from "./audit-middleware.ts";
import {
  assertAuditCoverage,
  mutatingRouteKeys,
  sweepAuditRoutes,
} from "./audit-route-sweep.ts";

/** A fake app: one mapped, one exempt and one baseline route, plus reads. */
function fakeApp(extra?: (app: Hono) => void): Hono {
  const app = new Hono();
  app.use("*", async (_c, next) => next());
  app.get("/things", (c) => c.json([]));
  app.post("/things", (c) => c.json({}));
  app.delete("/things/:id", (c) => c.body(null, 204));
  app.post("/logout", (c) => c.body(null, 204));
  extra?.(app);
  return app;
}

const ACTIONS: AuditActionEntry[] = [
  {
    method: "POST",
    path: "/things",
    action: "thing.create",
    targetType: "thing",
  },
];
const EXEMPT = [{ method: "POST", path: "/logout", reason: "session only" }];
const BASELINE = ["DELETE /things/:id"];

const opts = (app: Hono) => ({
  routes: app.routes,
  actions: ACTIONS,
  exempt: EXEMPT,
  baseline: BASELINE,
});

describe("mutatingRouteKeys", () => {
  it("keeps distinct mutating handler routes only", () => {
    expect(mutatingRouteKeys(fakeApp().routes).sort()).toEqual([
      "DELETE /things/:id",
      "POST /logout",
      "POST /things",
    ]);
  });
});

describe("audit route sweep", () => {
  it("passes when every route is mapped, exempt or baselined", () => {
    const r = sweepAuditRoutes(opts(fakeApp()));
    expect(r.checked).toBe(3);
    expect(() => assertAuditCoverage(opts(fakeApp()))).not.toThrow();
  });

  it("fails for a new unmapped mutating route", () => {
    const app = fakeApp((a) => a.patch("/things/:id", (c) => c.json({})));
    expect(sweepAuditRoutes(opts(app)).unmapped).toEqual(["PATCH /things/:id"]);
    expect(() => assertAuditCoverage(opts(app))).toThrow("PATCH /things/:id");
  });

  it("fails for a stale map entry", () => {
    const o = {
      ...opts(fakeApp()),
      actions: [
        ...ACTIONS,
        {
          method: "PUT" as const,
          path: "/gone",
          action: "gone.put",
          targetType: "gone",
        },
      ],
    };
    expect(sweepAuditRoutes(o).staleActions).toEqual(["PUT /gone"]);
    expect(() => assertAuditCoverage(o)).toThrow("match no route");
  });

  it("fails for a stale baseline entry (route gone)", () => {
    const o = { ...opts(fakeApp()), baseline: [...BASELINE, "POST /gone"] };
    expect(sweepAuditRoutes(o).staleBaseline).toEqual(["POST /gone"]);
    expect(() => assertAuditCoverage(o)).toThrow("POST /gone");
  });

  it("fails for a baseline entry that is now mapped (baseline only shrinks)", () => {
    const o = { ...opts(fakeApp()), baseline: [...BASELINE, "POST /things"] };
    expect(sweepAuditRoutes(o).staleBaseline).toEqual(["POST /things"]);
    expect(() => assertAuditCoverage(o)).toThrow("may only shrink");
  });

  it("fails when a route removed from the baseline is not mapped", () => {
    const o = { ...opts(fakeApp()), baseline: [] };
    expect(sweepAuditRoutes(o).unmapped).toEqual(["DELETE /things/:id"]);
    expect(() => assertAuditCoverage(o)).toThrow("DELETE /things/:id");
  });

  it("fails for a stale exempt entry", () => {
    const o = {
      ...opts(fakeApp()),
      exempt: [...EXEMPT, { method: "POST", path: "/old", reason: "x" }],
    };
    expect(sweepAuditRoutes(o).staleExempt).toEqual(["POST /old"]);
    expect(() => assertAuditCoverage(o)).toThrow("POST /old");
  });

  it("fails for a route both mapped and exempt", () => {
    const o = {
      ...opts(fakeApp()),
      exempt: [...EXEMPT, { method: "POST", path: "/things", reason: "x" }],
    };
    expect(sweepAuditRoutes(o).conflicting).toEqual(["POST /things"]);
    expect(() => assertAuditCoverage(o)).toThrow("both mapped and exempt");
  });

  it("fails for a map entry naming a missing path parameter", () => {
    const o = {
      ...opts(fakeApp()),
      actions: [{ ...ACTIONS[0], targetParam: "id" } as AuditActionEntry],
    };
    expect(sweepAuditRoutes(o).invalidParams).toEqual([
      { key: "POST /things", param: "id" },
    ]);
    expect(() => assertAuditCoverage(o)).toThrow("POST /things (id)");
  });
});
