/**
 * admin/scripts/backfill-member-id.ts (ACM-1.2)
 *
 *   DATABASE_URL_SHIPWRIGHT_ADMIN=... bun admin/scripts/backfill-member-id.ts [--dry-run | --verify] [--overrides overrides.json] [--report report.json]
 *
 * overrides.json: { "alice@old.com": "<AccountMember.id>" }. Overrides win over
 * the automatic email match. --dry-run changes nothing. --verify is a read-only
 * check: it reports null and dangling memberId counts and emails per table and
 * exits 1 when any exist (0 when clean).
 */

import { readFileSync, writeFileSync } from "node:fs";
import { parseFlags } from "@app-vitals/agent-lib/cli-flags";
import {
  parseOverrides,
  runMemberIdBackfill,
  verifyMemberIds,
} from "../src/member-id-backfill.ts";
import { createAdminPrismaClient } from "../src/prisma-client.ts";

const flags = parseFlags(process.argv.slice(2), ["--overrides", "--report"], {
  booleans: ["--dry-run", "--verify"],
});
const url = process.env.DATABASE_URL_SHIPWRIGHT_ADMIN;
if (!url) {
  console.error("DATABASE_URL_SHIPWRIGHT_ADMIN is required");
  process.exit(2);
}

const prisma = createAdminPrismaClient(url);
try {
  if (flags["--verify"]) {
    const verified = await verifyMemberIds(prisma);
    console.log(JSON.stringify(verified, null, 2));
    if (verified.hasProblems) process.exitCode = 1;
  } else {
    const overrides = flags["--overrides"]
      ? parseOverrides(readFileSync(flags["--overrides"], "utf8"))
      : undefined;
    const report = await runMemberIdBackfill(prisma, {
      dryRun: flags["--dry-run"],
      overrides,
    });
    const body = JSON.stringify(report, null, 2);
    if (flags["--report"]) writeFileSync(flags["--report"], `${body}\n`);
    console.log(body);
  }
} finally {
  await prisma.$disconnect();
}
