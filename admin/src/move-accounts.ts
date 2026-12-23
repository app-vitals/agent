/**
 * admin/src/move-accounts.ts
 *
 * multi-account-2.6: admin CLI that creates accounts and moves members,
 * agents and deployment-wide settings between accounts, driven by a mapping
 * file kept outside the repo. Ships in the admin image; the runbook (order
 * with the task-data move, pausing scheduled jobs, recovery) is
 * docs/account-move.md.
 *
 *   bun admin/src/move-accounts.ts --mapping FILE                   # preview (default)
 *   bun admin/src/move-accounts.ts --mapping FILE --apply --receipt OUT
 *   bun admin/src/move-accounts.ts --reverse RECEIPT                # preview the reverse
 *   bun admin/src/move-accounts.ts --reverse RECEIPT --apply
 *
 * Reads DATABASE_URL_SHIPWRIGHT_ADMIN. Exit codes: 0 ok, 1 refused (nothing
 * written), 2 usage or input error, 3 unexpected error (rolled back).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  applyMove,
  applyReverse,
  formatPlan,
  MoveInputError,
  MoveRefusedError,
  parseMapping,
  parseReceipt,
  planMove,
  planReverse,
} from "./account-move.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

export const USAGE: string = `Move accounts, members, agents and deployment-wide settings in the admin database.

Usage:
  move-accounts --mapping FILE                       preview (default, writes nothing)
  move-accounts --mapping FILE --apply --receipt OUT apply in one transaction; OUT must not exist
  move-accounts --reverse RECEIPT                    preview putting back what RECEIPT moved
  move-accounts --reverse RECEIPT --apply            put it back

Mapping file (keep it outside the repo; see admin/account-move.example.json):
  { "accounts": [ { "id": "example-account", "name": "Example", "maxAgents": 1,
                    "agents": ["example-agent"],
                    "members": [ { "email": "owner@example.com", "role": "owner" } ] } ],
    "settings": [ { "setting": "slackConfigToken", "toAccountId": "example-account" } ] }

Reads DATABASE_URL_SHIPWRIGHT_ADMIN. See docs/account-move.md.
Exit codes: 0 ok, 1 refused (nothing written), 2 usage or input error.`;

export interface CliDeps {
  /** Injected for tests; otherwise built from DATABASE_URL_SHIPWRIGHT_ADMIN. */
  db?: PrismaClient;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

class UsageError extends Error {}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new MoveInputError(
      `cannot read JSON from ${path}: ${(err as Error).message}`,
    );
  }
}

export async function runMoveAccountsCli(
  argv: string[],
  deps: CliDeps = {},
): Promise<number> {
  const out = deps.stdout ?? ((s) => console.log(s));
  const err = deps.stderr ?? ((s) => console.error(s));
  let db = deps.db;
  const ownsDb = db === undefined;
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        mapping: { type: "string" },
        reverse: { type: "string" },
        receipt: { type: "string" },
        apply: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      out(USAGE);
      return 0;
    }
    if ((values.mapping === undefined) === (values.reverse === undefined)) {
      throw new UsageError("give exactly one of --mapping or --reverse");
    }
    if (values.mapping !== undefined && values.apply) {
      if (values.receipt === undefined) {
        throw new UsageError("--apply with --mapping needs --receipt OUT");
      }
      if (existsSync(values.receipt)) {
        throw new UsageError(
          `receipt ${values.receipt} already exists; never overwrite a receipt, pick a new path`,
        );
      }
    }
    if (values.reverse !== undefined && values.receipt !== undefined) {
      throw new UsageError("--receipt is only for --mapping --apply");
    }
    if (values.mapping === undefined && !values.apply && values.receipt) {
      throw new UsageError("--receipt needs --apply");
    }

    // Parse the input file before touching the database.
    const mapping =
      values.mapping !== undefined
        ? parseMapping(readJson(values.mapping))
        : undefined;
    const receipt =
      values.reverse !== undefined
        ? parseReceipt(readJson(values.reverse))
        : undefined;

    if (db === undefined) {
      const url = process.env.DATABASE_URL_SHIPWRIGHT_ADMIN;
      if (!url) {
        throw new UsageError("DATABASE_URL_SHIPWRIGHT_ADMIN is not set");
      }
      db = createAdminPrismaClient(url);
    }

    if (mapping !== undefined) {
      if (!values.apply) {
        out("PREVIEW (nothing written; add --apply --receipt OUT to move):");
        out(formatPlan(await planMove(db, mapping)));
        return 0;
      }
      const receiptPath = values.receipt as string;
      const applied = await applyMove(db, mapping, {
        // Written before commit so a committed move always has its receipt.
        beforeCommit: (r) =>
          writeFileSync(receiptPath, `${JSON.stringify(r, null, 2)}\n`, {
            flag: "wx",
          }),
      });
      out(`APPLIED. Receipt: ${receiptPath}`);
      out(
        formatPlan({
          changes: applied.changes,
          warnings: applied.warnings,
          skipped: [],
        }),
      );
      return 0;
    }

    const r = receipt as NonNullable<typeof receipt>;
    if (!values.apply) {
      out("REVERSE PREVIEW (nothing written; add --apply to move back):");
      out(formatPlan(await planReverse(db, r)));
      return 0;
    }
    out("REVERSED:");
    out(formatPlan(await applyReverse(db, r)));
    return 0;
  } catch (e) {
    if (e instanceof MoveRefusedError) {
      err("REFUSED (nothing written):");
      for (const reason of e.reasons) err(`  - ${reason}`);
      return 1;
    }
    if (e instanceof UsageError || e instanceof MoveInputError) {
      err(`error: ${e.message}`);
      err("run with --help for usage");
      return 2;
    }
    if (e instanceof TypeError && "code" in e) {
      // parseArgs: unknown or malformed option.
      err(`error: ${e.message}`);
      return 2;
    }
    throw e;
  } finally {
    if (ownsDb && db !== undefined) await db.$disconnect();
  }
}

if (import.meta.main) {
  runMoveAccountsCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(
        "[move-accounts] failed; the transaction rolls back on any error before commit:",
        e,
      );
      process.exit(3);
    },
  );
}
