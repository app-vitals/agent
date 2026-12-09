/**
 * admin/src/audit-env-detail.unit.test.ts
 * Env write detail carries key names only, and the sanitizer keeps it that way.
 */

import { describe, expect, it } from "bun:test";
import { sanitizeAuditDetail } from "./audit-detail.ts";
import { describeEnvDelete, describeEnvWrite } from "./audit-env-detail.ts";

const before = { env: { A: "x", S: "***" }, secretKeys: ["S"] };

describe("describeEnvWrite", () => {
  it("no snapshot: every key is created, credential-like keys flag secret", () => {
    expect(describeEnvWrite(null, { keys: ["API_TOKEN", "NAME"] })).toEqual({
      envKeys: ["API_TOKEN", "NAME"],
      envCreated: ["API_TOKEN", "NAME"],
      envSecretOn: ["API_TOKEN"],
    });
  });

  it("patch without a secret set leaves existing flags alone", () => {
    expect(describeEnvWrite(before, { keys: ["A", "S"] })).toEqual({
      envKeys: ["A", "S"],
      envUpdated: ["A", "S"],
    });
  });

  it("explicit set flips flags both ways", () => {
    const d = describeEnvWrite(before, {
      keys: ["A", "S"],
      secretKeys: new Set(["A"]),
    });
    expect(d.envSecretOn).toEqual(["A"]);
    expect(d.envSecretOff).toEqual(["S"]);
  });

  it("replaceAll lists omitted keys as deleted", () => {
    expect(
      describeEnvWrite(before, { keys: ["A"], replaceAll: true }).envDeleted,
    ).toEqual(["S"]);
  });

  it("output survives the sanitizer unchanged", () => {
    const d = describeEnvWrite(before, {
      keys: ["A", "NEW"],
      secretKeys: new Set(["A"]),
      replaceAll: true,
    });
    expect(sanitizeAuditDetail(d)).toEqual(d);
  });

  it("a secret-looking key name is redacted by the sanitizer", () => {
    const d = sanitizeAuditDetail(
      describeEnvWrite(null, { keys: ["sk-live-abc123"] }),
    );
    expect(JSON.stringify(d)).not.toContain("sk-live-abc123");
  });
});

describe("describeEnvDelete", () => {
  it("marks deleted only when the key existed", () => {
    expect(describeEnvDelete(before, "A").envDeleted).toEqual(["A"]);
    expect(describeEnvDelete(before, "Z").envDeleted).toBeUndefined();
  });
});
