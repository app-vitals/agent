import { describe, expect, test } from "bun:test";
import {
  AUDIT_DETAIL_CHANGED_ALLOWLIST,
  AUDIT_DETAIL_MAX_LIST,
  AUDIT_DETAIL_MAX_STRING,
  sanitizeAuditDetail,
} from "./audit-detail.ts";

describe("sanitizeAuditDetail", () => {
  test("empty / non-object input yields an empty detail", () => {
    expect(sanitizeAuditDetail(undefined)).toEqual({});
    expect(sanitizeAuditDetail(null)).toEqual({});
    expect(sanitizeAuditDetail("a string")).toEqual({ dropped: ["detail"] });
  });

  test("keeps key names, ids and token id", () => {
    expect(
      sanitizeAuditDetail({
        envKeys: ["FOO", "BAR"],
        ids: ["a", "b"],
        tokenId: "tok_1",
      }),
    ).toEqual({ envKeys: ["FOO", "BAR"], ids: ["a", "b"], tokenId: "tok_1" });
  });

  test("keeps rotated credential names and drops value-shaped ones (CFGUX-10.5)", () => {
    expect(sanitizeAuditDetail({ rotated: ["widgets"] })).toEqual({
      rotated: ["widgets"],
    });
    const out = sanitizeAuditDetail({
      rotated: ["widgets", "KEY=made-up-value"],
    });
    expect(out.rotated).toEqual(["widgets"]);
    expect(out.dropped).toContain("rotated");
  });

  test("drops over-long identifiers and caps list size", () => {
    const long = "x".repeat(AUDIT_DETAIL_MAX_STRING + 50);
    const out = sanitizeAuditDetail({
      tokenId: long,
      ids: Array.from(
        { length: AUDIT_DETAIL_MAX_LIST + 5 },
        (_, i) => `id${i}`,
      ),
    });
    expect(out.tokenId).toBeUndefined();
    expect(out.dropped).toContain("tokenId");
    expect(out.ids?.length).toBe(AUDIT_DETAIL_MAX_LIST);
  });

  test("changed keeps only allowlisted scalar settings", () => {
    const allowed = AUDIT_DETAIL_CHANGED_ALLOWLIST[0] as string;
    const out = sanitizeAuditDetail({
      changed: { [allowed]: "v", password: "hunter2", [`${allowed}x`]: 1 },
    });
    expect(out.changed).toEqual({ [allowed]: "v" });
    expect(out.dropped).toEqual(["changed.password", `changed.${allowed}x`]);
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });

  test("non-scalar changed value is dropped, not stored", () => {
    const allowed = AUDIT_DETAIL_CHANGED_ALLOWLIST[0] as string;
    const out = sanitizeAuditDetail({
      changed: { [allowed]: { a: "secret" } },
    });
    expect(out.changed).toBeUndefined();
    expect(out.dropped).toEqual([`changed.${allowed}`]);
  });

  test("unknown top-level keys are dropped, names only", () => {
    const out = sanitizeAuditDetail({ token: "sk-secret", envKeys: ["A"] });
    expect(out).toEqual({ envKeys: ["A"], dropped: ["token"] });
  });

  test("envKeys given as an object (values!) is dropped entirely", () => {
    const out = sanitizeAuditDetail({ envKeys: { A: "sk-secret" } });
    expect(out).toEqual({ dropped: ["envKeys"] });
  });

  test("non-string list members are dropped", () => {
    const out = sanitizeAuditDetail({ ids: ["a", 5, { x: 1 }] });
    expect(out.ids).toEqual(["a"]);
    expect(out.dropped).toEqual(["ids"]);
  });
});

describe("sanitizeAuditDetail value-shaped strings in permitted slots", () => {
  const SECRET = "sk-live-abc123SECRET";
  test("tokenId, envKeys, ids and key names carrying secrets are dropped", () => {
    const out = sanitizeAuditDetail({
      tokenId: SECRET,
      envKeys: ["API_KEY=" + SECRET, "OK_NAME"],
      ids: [SECRET, "id_1"],
      [SECRET]: 1,
      changed: { [SECRET]: "x" },
    });
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(out.envKeys).toEqual(["OK_NAME"]);
    expect(out.ids).toEqual(["id_1"]);
    expect(out.tokenId).toBeUndefined();
  });
});

describe("sanitizeAuditDetail secret-looking changed values", () => {
  test("changed.description / changed.name with secret-like strings are dropped", () => {
    const out = sanitizeAuditDetail({
      changed: {
        description: "rotated to sk-live-FAKE000",
        name: "FAKE_KEY=not-a-real-value",
        status: "ghp_FAKEFAKEFAKE",
        schedule: "0 9 * * *",
        timezone: "America/New_York",
        displayName: "Nightly report",
      },
    });
    expect(out.changed).toEqual({
      schedule: "0 9 * * *",
      timezone: "America/New_York",
      displayName: "Nightly report",
    });
    expect(out.dropped).toEqual([
      "changed.description",
      "changed.name",
      "changed.status",
    ]);
    const text = JSON.stringify(out);
    expect(text).not.toContain("sk-live-FAKE000");
    expect(text).not.toContain("not-a-real-value");
    expect(text).not.toContain("ghp_FAKEFAKEFAKE");
  });

  test("non-string changed scalars are unaffected", () => {
    const out = sanitizeAuditDetail({
      changed: { enabled: false, model: null },
    });
    expect(out).toEqual({ changed: { enabled: false, model: null } });
  });
});

describe("sanitizeAuditDetail changes (before/after)", () => {
  test("keeps before and after for allowlisted fields", () => {
    const out = sanitizeAuditDetail({
      changes: {
        autoPostReviews: { before: false, after: true },
        minConfidence: { before: 50, after: 80 },
        reviewAuthorAllowlistCount: { before: 2, after: 3 },
      },
    });
    expect(out).toEqual({
      changes: {
        autoPostReviews: { before: false, after: true },
        minConfidence: { before: 50, after: 80 },
        reviewAuthorAllowlistCount: { before: 2, after: 3 },
      },
    });
  });

  test("a non-allowlisted field is dropped by name, values never recorded", () => {
    const out = sanitizeAuditDetail({
      changes: {
        autoPostReviews: { before: false, after: true },
        slackBotToken: { before: "old-value", after: "new-value" },
      },
    });
    expect(out.changes).toEqual({
      autoPostReviews: { before: false, after: true },
    });
    expect(out.dropped).toEqual(["changes.slackBotToken"]);
    expect(JSON.stringify(out)).not.toContain("old-value");
    expect(JSON.stringify(out)).not.toContain("new-value");
  });

  test("secret-looking or non-scalar before/after drops the whole field", () => {
    const out = sanitizeAuditDetail({
      changes: {
        description: { before: "ok", after: "sk-abc123" },
        model: { before: { a: 1 }, after: "x" },
        status: "plain",
      },
    });
    expect(out.changes).toBeUndefined();
    expect(out.dropped).toEqual([
      "changes.description",
      "changes.model",
      "changes.status",
    ]);
  });

  test("non-object changes is dropped", () => {
    expect(sanitizeAuditDetail({ changes: [] }).dropped).toEqual(["changes"]);
  });
});

describe("sanitizeAuditDetail member", () => {
  test("keeps an email address or an id and records role changes", () => {
    expect(sanitizeAuditDetail({ member: "a.b+c@x.com" }).member).toBe(
      "a.b+c@x.com",
    );
    expect(sanitizeAuditDetail({ member: "mem_123" }).member).toBe("mem_123");
    expect(
      sanitizeAuditDetail({
        changes: { role: { before: "member", after: null } },
      }).changes,
    ).toEqual({ role: { before: "member", after: null } });
  });

  test("drops free text and secret-prefixed values", () => {
    const out = sanitizeAuditDetail({ member: "token=abc def" });
    expect(out.member).toBeUndefined();
    expect(out.dropped).toEqual(["member"]);
    expect(sanitizeAuditDetail({ member: "sk-abc@x.com" }).member).toBe(
      undefined,
    );
  });
});

describe("sanitizeAuditDetail origin", () => {
  test("keeps an identifier-shaped origin", () => {
    expect(sanitizeAuditDetail({ origin: "mcp" }).origin).toBe("mcp");
  });

  test("drops an origin that is not an identifier", () => {
    const out = sanitizeAuditDetail({ origin: "a b=c" });
    expect(out.origin).toBeUndefined();
    expect(out.dropped).toEqual(["origin"]);
  });
});
