/**
 * admin/src/audit-config-detail.unit.test.ts
 * Helpers that stage names, ids and before/after for configuration audits,
 * and the settings diff's changed-field names.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  changesFor,
  presentKeys,
  safeRead,
  scalarChange,
  stageConfigAudit,
} from "./audit-config-detail.ts";
import { sanitizeAuditDetail } from "./audit-detail.ts";
import { diffAgentSettings } from "./audit-settings-diff.ts";

describe("audit-config-detail", () => {
  it("presentKeys lists defined fields only", () => {
    expect(presentKeys({ a: 1, b: undefined, c: null })).toEqual(["a", "c"]);
    expect(presentKeys(undefined)).toEqual([]);
  });

  it("scalarChange and changesFor report only differing scalars", () => {
    expect(scalarChange(true, false)).toEqual({ before: true, after: false });
    expect(scalarChange(1, 1)).toBeUndefined();
    expect(scalarChange({}, 1)).toBeUndefined();
    expect(
      changesFor(
        ["enabled", "schedule"],
        { enabled: true, schedule: "a" },
        { enabled: false, schedule: "a" },
      ),
    ).toEqual({ enabled: { before: true, after: false } });
    expect(
      changesFor(["enabled"], undefined, { enabled: true }),
    ).toBeUndefined();
  });

  it("safeRead swallows a failing read", async () => {
    expect(
      await safeRead(async () => {
        throw new Error("x");
      }),
    ).toBeUndefined();
    expect(await safeRead(async () => 3)).toBe(3);
  });

  it("stageConfigAudit stages nothing for empty detail", async () => {
    const app = new Hono();
    let seen: unknown = "unset";
    app.get("/", (c) => {
      stageConfigAudit(c, { keys: [], ids: [undefined] });
      seen = c.get("auditDetail" as never);
      return c.text("ok");
    });
    await app.request("/");
    expect(seen).toBeUndefined();
  });

  it("plugin specs with @ survive the detail guard", () => {
    expect(sanitizeAuditDetail({ ids: ["my-plugin@org/market"] })).toEqual({
      ids: ["my-plugin@org/market"],
    });
  });
});

describe("diffAgentSettings changed-field names", () => {
  it("names a reviewer list whose contents changed at the same size", () => {
    const diff = diffAgentSettings(
      { reviewAuthorAllowlist: ["a"] },
      { reviewAuthorAllowlist: ["b"] },
    );
    expect(diff).toEqual({ keys: ["reviewAuthorAllowlist"] });
  });

  it("names scalar fields and list fields with before/after counts", () => {
    const diff = diffAgentSettings(
      { minConfidence: 50, patchAuthorAllowlist: [] },
      { minConfidence: 80, patchAuthorAllowlist: ["x"] },
    );
    expect(diff?.keys).toEqual(["minConfidence", "patchAuthorAllowlist"]);
    expect(diff?.changes).toEqual({
      minConfidence: { before: 50, after: 80 },
      patchAuthorAllowlistCount: { before: 0, after: 1 },
    });
  });

  it("records reviewOnRequest and reviewRetentionDays with before and after values", () => {
    const diff = diffAgentSettings(
      { reviewOnRequest: true, reviewRetentionDays: 30 },
      { reviewOnRequest: false, reviewRetentionDays: 0 },
    );
    expect(diff?.keys).toEqual(["reviewOnRequest", "reviewRetentionDays"]);
    expect(diff?.changes).toEqual({
      reviewOnRequest: { before: true, after: false },
      reviewRetentionDays: { before: 30, after: 0 },
    });
  });

  it("returns undefined when nothing changed", () => {
    expect(
      diffAgentSettings(
        { minConfidence: 50, repos: ["a", "b"] },
        { minConfidence: 50, repos: ["b", "a"] },
      ),
    ).toBeUndefined();
  });
});
