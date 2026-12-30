/**
 * admin/src/secret-crypto-report.ts
 *
 * Operator CLI: reports how every shared-crypto secret store is stored
 * (empty, decryptable, undecryptable, plaintext) and, with --apply,
 * re-encrypts plaintext rows with the configured key. Ships in the admin
 * image; usage is in docs/agent-key-files.md.
 *
 *   bun admin/src/secret-crypto-report.ts            # dry run (default)
 *   bun admin/src/secret-crypto-report.ts --apply    # re-encrypt plaintext rows
 *
 * Reads DATABASE_URL_SHIPWRIGHT_ADMIN and SHIPWRIGHT_ENCRYPTION_KEY. Exit
 * codes: 0 clean, 1 plaintext or undecryptable rows remain (or a batch
 * failed), 2 usage error or refused (nothing written), 3 unexpected error.
 *
 * No stored value is ever printed or logged, and no caught error message is
 * printed (a driver error can echo a value): output carries store names,
 * counts, row ids and agent ids only.
 */

import { parseArgs } from "node:util";
import type { PrismaClient } from "../prisma/client/client.ts";
import { decrypt, encrypt, isValidKeyHex } from "./crypto.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import {
  classifyStoredSecret,
  type StoredSecretClass,
} from "./secret-store-classifier.ts";
import {
  readStoredCiphertext,
  SECRET_STORE_INVENTORY,
  type SecretStoreEntry,
  secretStoreRowLabel,
  writeStoredCiphertext,
} from "./secret-store-inventory.ts";

export const SECRET_REPORT_USAGE: string = `Report and re-encrypt secrets stored in the admin database.

Usage:
  secret-crypto-report            dry run (default, writes nothing)
  secret-crypto-report --apply    re-encrypt plaintext rows with SHIPWRIGHT_ENCRYPTION_KEY

For each store (model.column) the report counts rows by class: empty,
decryptable, undecryptable, plaintext. Undecryptable rows are listed by row id
and agent id only; they are never changed. No stored value is printed.

--apply writes plaintext rows as ciphertext in batches (one transaction per
batch), verifies each by decrypting after the write, and is idempotent. It
refuses to run without a valid SHIPWRIGHT_ENCRYPTION_KEY (64 hex characters).

Reads DATABASE_URL_SHIPWRIGHT_ADMIN. See docs/agent-key-files.md.
Exit codes: 0 clean, 1 plaintext or undecryptable rows remain or a batch
failed, 2 usage error or refused (nothing written), 3 unexpected error.`;

export const SECRET_CLASSES: readonly StoredSecretClass[] = [
  "empty",
  "decryptable",
  "undecryptable",
  "plaintext",
];

export const DEFAULT_BATCH_SIZE: number = 100;

export class SecretReportUsageError extends Error {}

export interface SecretReportArgs {
  apply: boolean;
  help: boolean;
}

/** Parses argv. Throws SecretReportUsageError on anything unknown. */
export function parseSecretReportArgs(argv: string[]): SecretReportArgs {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        apply: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    return { apply: values.apply === true, help: values.help === true };
  } catch {
    // The parser's message can echo the offending argument; keep it out.
    throw new SecretReportUsageError("unknown or malformed option");
  }
}

export interface UndecryptableRow {
  rowId: string;
  /** Owning agent id, null when the model has none. */
  agentId: string | null;
}

export interface StoreReport {
  model: string;
  column: string;
  counts: Record<StoredSecretClass, number>;
  undecryptable: UndecryptableRow[];
}

export interface FailedBatch {
  model: string;
  column: string;
  /** Row labels (model.column#id) of the rolled-back batch. */
  labels: string[];
}

export interface SecretCryptoReport {
  stores: StoreReport[];
  /** Plaintext rows re-encrypted and verified (apply only). */
  applied: number;
  failedBatches: FailedBatch[];
}

export function emptyCounts(): Record<StoredSecretClass, number> {
  return { empty: 0, decryptable: 0, undecryptable: 0, plaintext: 0 };
}

/** Process exit code for a finished report: non-zero when anything needs attention. */
export function reportExitCode(report: SecretCryptoReport): number {
  if (report.failedBatches.length > 0) return 1;
  for (const s of report.stores) {
    if (s.counts.plaintext > 0 || s.counts.undecryptable > 0) return 1;
  }
  return 0;
}

export interface FormatReportOptions {
  apply: boolean;
}

/** Plain-text report. Counts, row ids and agent ids only. */
export function formatSecretReport(
  report: SecretCryptoReport,
  options: FormatReportOptions,
): string {
  const lines: string[] = [];
  lines.push(
    options.apply
      ? "APPLIED (plaintext rows re-encrypted and verified):"
      : "DRY RUN (nothing written; add --apply to re-encrypt plaintext rows):",
  );
  for (const s of report.stores) {
    const c = s.counts;
    lines.push(
      `${s.model}.${s.column}: empty ${c.empty}, decryptable ${c.decryptable}, undecryptable ${c.undecryptable}, plaintext ${c.plaintext}`,
    );
    for (const u of s.undecryptable) {
      lines.push(
        `  undecryptable row ${u.rowId}, agent ${u.agentId ?? "(none)"}`,
      );
    }
  }
  if (options.apply) {
    lines.push(`re-encrypted: ${report.applied}`);
    for (const f of report.failedBatches) {
      lines.push(
        `FAILED batch (rolled back, nothing written for it): ${f.labels.join(", ")}`,
      );
    }
  }
  const total = report.stores.reduce(
    (n, s) => n + s.counts.plaintext + s.counts.undecryptable,
    0,
  );
  lines.push(
    total === 0 && report.failedBatches.length === 0
      ? "OK: no plaintext or undecryptable rows."
      : "ATTENTION: plaintext or undecryptable rows remain, or a batch failed.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Database part
// ---------------------------------------------------------------------------

interface RawRow {
  id: string;
  agentId?: string | null;
  server?: { agentId: string } | null;
  [column: string]: unknown;
}

interface StoreDelegate {
  findMany(args: Record<string, unknown>): Promise<RawRow[]>;
  updateMany(args: Record<string, unknown>): Promise<{ count: number }>;
}

interface StoreAccess {
  delegateName: string;
  /** Extra relation select for the owning agent id. */
  select: Record<string, unknown>;
  /** Extra filter (template items: only env items hold a ciphertext). */
  where: Record<string, unknown>;
}

const OWN_AGENT_ID = { agentId: true };

const STORE_ACCESS: Record<string, StoreAccess> = {
  AgentEnv: { delegateName: "agentEnv", select: OWN_AGENT_ID, where: {} },
  AgentTemplateItem: {
    delegateName: "agentTemplateItem",
    select: {},
    where: { kind: "env" },
  },
  AgentGitHubApp: {
    delegateName: "agentGitHubApp",
    select: OWN_AGENT_ID,
    where: {},
  },
  AgentMcpServer: {
    delegateName: "agentMcpServer",
    select: OWN_AGENT_ID,
    where: {},
  },
  AgentCredentialRoute: {
    delegateName: "agentCredentialRoute",
    select: OWN_AGENT_ID,
    where: {},
  },
  AgentRuntimeCredential: {
    delegateName: "agentRuntimeCredential",
    select: OWN_AGENT_ID,
    where: {},
  },
  AgentSlackApp: {
    delegateName: "agentSlackApp",
    select: OWN_AGENT_ID,
    where: {},
  },
  McpOAuthConnection: {
    delegateName: "mcpOAuthConnection",
    select: { server: { select: { agentId: true } } },
    where: {},
  },
  // Account-scoped, not agent-scoped: rows carry no owning agent id.
  AccountRegistry: {
    delegateName: "accountRegistry",
    select: {},
    where: {},
  },
  // Account-scoped like AccountRegistry: no owning agent id.
  AccountSecret: {
    delegateName: "accountSecret",
    select: {},
    where: {},
  },
  AgentSecret: { delegateName: "agentSecret", select: OWN_AGENT_ID, where: {} },
};

interface Tx {
  [delegate: string]: unknown;
}

function accessFor(entry: SecretStoreEntry): StoreAccess {
  const a = STORE_ACCESS[entry.model];
  if (!a) throw new Error(`no access mapping for ${entry.model}`);
  return a;
}

function delegateOf(client: unknown, entry: SecretStoreEntry): StoreDelegate {
  return (client as Tx)[accessFor(entry).delegateName] as StoreDelegate;
}

function agentIdOf(row: RawRow): string | null {
  return row.agentId ?? row.server?.agentId ?? null;
}

async function* pages(
  db: PrismaClient,
  entry: SecretStoreEntry,
  batchSize: number,
): AsyncGenerator<RawRow[]> {
  const access = accessFor(entry);
  const delegate = delegateOf(db, entry);
  let after: string | undefined;
  for (;;) {
    const rows = await delegate.findMany({
      where: access.where,
      select: { id: true, [entry.column]: true, ...access.select },
      orderBy: { id: "asc" },
      take: batchSize,
      ...(after === undefined ? {} : { cursor: { id: after }, skip: 1 }),
    });
    if (rows.length === 0) return;
    yield rows;
    after = (rows[rows.length - 1] as RawRow).id;
    if (rows.length < batchSize) return;
  }
}

function storedOf(entry: SecretStoreEntry, row: RawRow): string | null {
  return readStoredCiphertext(entry, row[entry.column]);
}

export interface ScanOptions {
  keyHex: string | undefined;
  batchSize?: number;
}

/** Read-only scan of every inventoried store. */
export async function scanSecretStores(
  db: PrismaClient,
  options: ScanOptions,
): Promise<SecretCryptoReport> {
  const stores: StoreReport[] = [];
  for (const entry of SECRET_STORE_INVENTORY) {
    const report: StoreReport = {
      model: entry.model,
      column: entry.column,
      counts: emptyCounts(),
      undecryptable: [],
    };
    for await (const rows of pages(
      db,
      entry,
      options.batchSize ?? DEFAULT_BATCH_SIZE,
    )) {
      for (const row of rows) {
        const cls = classifyStoredSecret(storedOf(entry, row), options.keyHex);
        report.counts[cls]++;
        if (cls === "undecryptable") {
          report.undecryptable.push({
            rowId: row.id,
            agentId: agentIdOf(row),
          });
        }
      }
    }
    stores.push(report);
  }
  return { stores, applied: 0, failedBatches: [] };
}

export interface ApplyHooks {
  /**
   * Called inside a batch's transaction after a row is written and before it
   * is verified. A throw rolls the whole batch back. For tests.
   */
  afterWrite?: (label: string) => void | Promise<void>;
}

export interface ApplyOptions extends ScanOptions {
  hooks?: ApplyHooks;
}

export class SecretRefusedError extends Error {}

/**
 * Re-encrypts plaintext rows with `keyHex`, one transaction per batch, and
 * verifies each write by decrypting it. Returns the report of the state the
 * scan saw plus what was applied: rows re-encrypted move from "plaintext" to
 * "decryptable". Undecryptable rows are reported and never written.
 */
export async function applySecretReencrypt(
  db: PrismaClient,
  options: ApplyOptions & { keyHex: string },
): Promise<SecretCryptoReport> {
  const keyHex = options.keyHex;
  if (!isValidKeyHex(keyHex)) {
    throw new SecretRefusedError(
      "invalid or missing SHIPWRIGHT_ENCRYPTION_KEY",
    );
  }
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const stores: StoreReport[] = [];
  const failedBatches: FailedBatch[] = [];
  let applied = 0;

  for (const entry of SECRET_STORE_INVENTORY) {
    const report: StoreReport = {
      model: entry.model,
      column: entry.column,
      counts: emptyCounts(),
      undecryptable: [],
    };
    for await (const rows of pages(db, entry, batchSize)) {
      const todo: RawRow[] = [];
      for (const row of rows) {
        const cls = classifyStoredSecret(storedOf(entry, row), keyHex);
        report.counts[cls]++;
        if (cls === "undecryptable") {
          report.undecryptable.push({
            rowId: row.id,
            agentId: agentIdOf(row),
          });
        } else if (cls === "plaintext") {
          todo.push(row);
        }
      }
      if (todo.length === 0) continue;
      try {
        await db.$transaction(async (tx) => {
          const delegate = delegateOf(tx, entry);
          for (const row of todo) {
            const plain = storedOf(entry, row) as string;
            const label = secretStoreRowLabel(entry, row.id);
            const data = writeStoredCiphertext(
              entry,
              row[entry.column],
              encrypt(plain, keyHex),
            );
            // Compare-and-set: only write if the row is unchanged since the scan.
            const { count } = await delegate.updateMany({
              where: {
                id: row.id,
                [entry.column]: { equals: row[entry.column] },
              },
              data: { [entry.column]: data },
            });
            if (count !== 1)
              throw new Error(`row changed during apply: ${label}`);
            await options.hooks?.afterWrite?.(label);
            const back = (
              await delegate.findMany({
                where: { id: row.id },
                select: { id: true, [entry.column]: true },
              })
            )[0];
            const stored = back ? storedOf(entry, back) : null;
            if (stored === null || decrypt(stored, keyHex) !== plain) {
              throw new Error(`verification failed for ${label}`);
            }
          }
        });
        applied += todo.length;
        report.counts.plaintext -= todo.length;
        report.counts.decryptable += todo.length;
      } catch {
        // The error is dropped on purpose: a driver error can echo a value.
        failedBatches.push({
          model: entry.model,
          column: entry.column,
          labels: todo.map((r) => secretStoreRowLabel(entry, r.id)),
        });
      }
    }
    stores.push(report);
  }
  return { stores, applied, failedBatches };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface SecretReportCliDeps {
  /** Injected for tests; otherwise built from DATABASE_URL_SHIPWRIGHT_ADMIN. */
  db?: PrismaClient;
  /** Defaults to process.env.SHIPWRIGHT_ENCRYPTION_KEY. */
  keyHex?: string;
  batchSize?: number;
  hooks?: ApplyHooks;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export async function runSecretCryptoReportCli(
  argv: string[],
  deps: SecretReportCliDeps = {},
): Promise<number> {
  const out = deps.stdout ?? ((s) => console.log(s));
  const err = deps.stderr ?? ((s) => console.error(s));
  let db = deps.db;
  const ownsDb = db === undefined;
  try {
    const args = parseSecretReportArgs(argv);
    if (args.help) {
      out(SECRET_REPORT_USAGE);
      return 0;
    }
    const keyHex =
      "keyHex" in deps ? deps.keyHex : process.env.SHIPWRIGHT_ENCRYPTION_KEY;
    if (args.apply && (!keyHex || !isValidKeyHex(keyHex))) {
      err(
        "REFUSED (nothing written): --apply needs a valid SHIPWRIGHT_ENCRYPTION_KEY (64 hex characters).",
      );
      return 2;
    }
    if (db === undefined) {
      const url = process.env.DATABASE_URL_SHIPWRIGHT_ADMIN;
      if (!url) {
        throw new SecretReportUsageError(
          "DATABASE_URL_SHIPWRIGHT_ADMIN is not set",
        );
      }
      db = createAdminPrismaClient(url);
    }
    const report = args.apply
      ? await applySecretReencrypt(db, {
          keyHex: keyHex as string,
          batchSize: deps.batchSize,
          hooks: deps.hooks,
        })
      : await scanSecretStores(db, { keyHex, batchSize: deps.batchSize });
    out(formatSecretReport(report, { apply: args.apply }));
    return reportExitCode(report);
  } catch (e) {
    if (e instanceof SecretReportUsageError) {
      err(`error: ${e.message}`);
      err("run with --help for usage");
      return 2;
    }
    // Never print e.message: a driver error can echo a stored value.
    err(
      `error: unexpected failure (${(e as Error).name}); nothing printed from the data`,
    );
    return 3;
  } finally {
    if (ownsDb && db !== undefined) await db.$disconnect();
  }
}

if (import.meta.main) {
  runSecretCryptoReportCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => {
      console.error("[secret-crypto-report] failed");
      process.exit(3);
    },
  );
}
