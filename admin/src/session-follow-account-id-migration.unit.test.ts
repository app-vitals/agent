/**
 * admin/src/session-follow-account-id-migration.unit.test.ts
 * Static checks on the accountId migration SQL: idempotency, additivity, and
 * the backfill mapping (lowercased email -> AccountMember, only NULL rows).
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  new URL(
    "../prisma/migrations/20261203000000_add_account_id_to_session_follow_and_alert_state/migration.sql",
    import.meta.url,
  ),
  "utf8",
);
const code = sql.replace(/^--.*$/gm, "");
const TABLES = ["SessionFollow", "SessionAlertState"];

describe("accountId migration SQL", () => {
  it.each(TABLES)("%s: idempotent nullable column and unique index", (t) => {
    expect(code).toContain(
      `ALTER TABLE "${t}" ADD COLUMN IF NOT EXISTS "accountId" TEXT;`,
    );
    expect(code).toContain(
      `CREATE UNIQUE INDEX IF NOT EXISTS "${t}_userEmail_accountId_sessionSlug_key" ON "${t}"("userEmail", "accountId", "sessionSlug");`,
    );
  });

  it.each(TABLES)(
    "%s: backfill maps lower(userEmail) and skips set rows",
    (t) => {
      const stmt = code
        .split(";")
        .find((s) => s.includes(`UPDATE "${t}"`)) as string;
      expect(stmt).toContain(`"AccountMember"`);
      expect(stmt).toContain(`t."accountId" IS NULL`);
      expect(stmt).toContain(`lower(t."userEmail") = m."email"`);
    },
  );

  it("is additive: no drops, no FKs, no NOT NULL", () => {
    expect(code).not.toMatch(/DROP |FOREIGN KEY|NOT NULL|REFERENCES/i);
  });

  it("reports the rows left NULL", () => {
    expect(code).toContain("RAISE NOTICE");
  });
});
