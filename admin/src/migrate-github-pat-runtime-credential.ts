/**
 * admin/src/migrate-github-pat-runtime-credential.ts
 *
 * One-shot operator CLI: moves each agent's GitHub PAT (GH_TOKEN) from the env
 * bundle (AgentEnv) into the runtime-only credential record
 * (AgentRuntimeCredential), without rotating it. Ships in the admin image;
 * usage is in docs/encryption-at-rest.md. Migration-only code: delete it, its
 * tests, its admin/Dockerfile line and its docs once no env copy is left.
 *
 *   bun admin/src/migrate-github-pat-runtime-credential.ts                 # dry run
 *   bun admin/src/migrate-github-pat-runtime-credential.ts --apply         # copy
 *   bun admin/src/migrate-github-pat-runtime-credential.ts --verify        # check
 *   bun admin/src/migrate-github-pat-runtime-credential.ts --delete-env    # preview
 *   bun admin/src/migrate-github-pat-runtime-credential.ts --delete-env --apply
 *   bun admin/src/migrate-github-pat-runtime-credential.ts --rollback      # preview
 *   bun admin/src/migrate-github-pat-runtime-credential.ts --rollback --apply
 *
 * Every mode takes `--agent ID`. An agent without a brokered gh or git route is
 * refused, and an env copy is deleted only where the record holds the same
 * value and the agent's runtime reads the record (github-pat-env-copy.ts).
 *
 * Env rows are written and deleted directly in the database, never through the
 * env routes: those mirror a removal into the record.
 *
 * Reads DATABASE_URL_SHIPWRIGHT_ADMIN and SHIPWRIGHT_ENCRYPTION_KEY. No stored
 * value is ever printed or logged, and no caught error message is printed (a
 * driver error can echo a value): output carries counts and agent ids only.
 */

import { secretsEqual } from "@app-vitals/agent-lib/secrets-equal";
import { parseArgs } from "node:util";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { isValidKeyHex } from "./crypto.ts";
import {
  type PatEnvCopyBlocker,
  patEnvCopyBlockers,
  RECORD_PAT_MIN_RUNTIME_VERSION,
} from "./github-pat-env-copy.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { makeSecretTokenCrypto, type TokenCrypto } from "./token-crypto.ts";

const PAT = "GH_TOKEN";

export const GITHUB_PAT_MIGRATION_USAGE: string = `Move GitHub PATs from the env bundle into the runtime-only credential record.

Usage:
  migrate-github-pat-runtime-credential                       dry run (default, writes nothing)
  migrate-github-pat-runtime-credential --apply               copy env PATs missing from the record
  migrate-github-pat-runtime-credential --verify              check every env PAT is in the record
  migrate-github-pat-runtime-credential --delete-env          preview deleting env copies (writes nothing)
  migrate-github-pat-runtime-credential --delete-env --apply  delete env copies the record holds
  migrate-github-pat-runtime-credential --rollback            preview the rollback (writes nothing)
  migrate-github-pat-runtime-credential --rollback --apply    restore the env copy, delete the record value
  --agent ID               limit to one agent (any mode)
  --runtime-reads-record   with --delete-env and --agent: you have checked that
                           the agent's runtime is ${RECORD_PAT_MIN_RUNTIME_VERSION} or later, where admin
                           cannot tell (self-hosted, or an image of unknown version)

An agent without a brokered gh or git route is refused: it still needs the env
copy. --apply never overwrites a record value that differs from the env, and
--delete-env never deletes such a copy: save the PAT again in the env editor
(which writes both), then re-run. --delete-env and --rollback do not rotate
anything. Output carries counts and agent ids only, never a value.

Rollback writes the record value, which is the one the runtime uses, back into
the env and deletes it from the record, also for a PAT connected after the
migration. Without --agent it covers every agent with a PAT in the record.
A runtime that reads the record only ignores the restored env copy, so roll the
runtime back to a release that reads it as well.

Writes need a valid SHIPWRIGHT_ENCRYPTION_KEY (64 hex characters).
Reads DATABASE_URL_SHIPWRIGHT_ADMIN. See docs/encryption-at-rest.md.
Exit codes: 0 done, 1 work remains or a check or agent failed,
2 usage error or refused (nothing written), 3 unexpected error.`;

export class GitHubPatMigrationUsageError extends Error {}

export type GitHubPatMigrationMode =
  | "dry-run"
  | "apply"
  | "verify"
  | "delete-env"
  | "rollback";

export interface GitHubPatMigrationArgs {
  mode: GitHubPatMigrationMode;
  write: boolean;
  agentId?: string;
  runtimeReadsRecord: boolean;
  help: boolean;
}

/** Parses argv. Throws GitHubPatMigrationUsageError, never echoing an argument. */
export function parseGitHubPatMigrationArgs(
  argv: string[],
): GitHubPatMigrationArgs {
  let values: {
    apply?: boolean;
    verify?: boolean;
    "delete-env"?: boolean;
    rollback?: boolean;
    "runtime-reads-record"?: boolean;
    agent?: string;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        apply: { type: "boolean" },
        verify: { type: "boolean" },
        "delete-env": { type: "boolean" },
        rollback: { type: "boolean" },
        "runtime-reads-record": { type: "boolean" },
        agent: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    // The parser's message can echo the offending argument; keep it out.
    throw new GitHubPatMigrationUsageError("unknown or malformed option");
  }
  const apply = values.apply === true;
  const verify = values.verify === true;
  const deleteEnv = values["delete-env"] === true;
  const rollback = values.rollback === true;
  const runtimeReadsRecord = values["runtime-reads-record"] === true;
  // An empty id (an unset shell variable) must not widen the run to everyone.
  if (values.agent === "") {
    throw new GitHubPatMigrationUsageError("--agent needs an agent id");
  }
  if (verify && (apply || deleteEnv || rollback)) {
    throw new GitHubPatMigrationUsageError(
      "--verify cannot be combined with --apply, --delete-env or --rollback",
    );
  }
  if (deleteEnv && rollback) {
    throw new GitHubPatMigrationUsageError(
      "--delete-env cannot be combined with --rollback",
    );
  }
  if (runtimeReadsRecord && !(deleteEnv && values.agent)) {
    throw new GitHubPatMigrationUsageError(
      "--runtime-reads-record is only valid with --delete-env and --agent",
    );
  }
  const mode: GitHubPatMigrationMode = verify
    ? "verify"
    : deleteEnv
      ? "delete-env"
      : rollback
        ? "rollback"
        : apply
          ? "apply"
          : "dry-run";
  return {
    mode,
    write: apply,
    agentId: values.agent,
    runtimeReadsRecord,
    help: values.help === true,
  };
}

// ---------------------------------------------------------------------------
// Pure planning
// ---------------------------------------------------------------------------

/** What one agent's two stores hold, and why it still needs an env copy. */
export interface GitHubPatAgentState {
  agentId: string;
  envPat: string | null;
  recordPat: string | null;
  blockers: PatEnvCopyBlocker[];
}

/** Agent ids by what each mode does with them. */
export interface GitHubPatMigrationPlan {
  /** An env PAT and no record value: --apply copies it. */
  toCopy: string[];
  /** Both stores hold the same value. */
  inRecord: string[];
  /** The record holds another value than the env; neither is touched. */
  differs: string[];
  /** Only the record holds the PAT: nothing left to do. */
  recordOnly: string[];
  /** An env PAT but no brokered gh or git route: never migrated. */
  refused: string[];
  /** Env copies --delete-env deletes. */
  toDelete: string[];
  /** Env copies kept because the runtime may not read the record. */
  keptEnv: string[];
  /** Record values --rollback moves back into the env. */
  toRestore: string[];
}

export interface PlanGitHubPatMigrationOptions {
  /** The operator has checked a runtime version admin cannot tell. */
  runtimeReadsRecord: boolean;
}

/** Decides every mode's work. Pure. */
export function planGitHubPatMigration(
  states: readonly GitHubPatAgentState[],
  options: PlanGitHubPatMigrationOptions,
): GitHubPatMigrationPlan {
  const plan: GitHubPatMigrationPlan = {
    toCopy: [],
    inRecord: [],
    differs: [],
    recordOnly: [],
    refused: [],
    toDelete: [],
    keptEnv: [],
    toRestore: [],
  };
  const sorted = [...states].sort((a, b) => a.agentId.localeCompare(b.agentId));
  for (const { agentId, envPat, recordPat, blockers } of sorted) {
    if (recordPat !== null) plan.toRestore.push(agentId);
    if (envPat === null) {
      if (recordPat !== null) plan.recordOnly.push(agentId);
      continue;
    }
    if (blockers.includes("no_brokered_github_route")) {
      plan.refused.push(agentId);
      continue;
    }
    if (recordPat === null) {
      plan.toCopy.push(agentId);
    } else if (!secretsEqual(recordPat, envPat)) {
      plan.differs.push(agentId);
    } else {
      plan.inRecord.push(agentId);
      const needsEnv = blockers.some(
        (b) =>
          !(b === "runtime_version_unconfirmed" && options.runtimeReadsRecord),
      );
      (needsEnv ? plan.keptEnv : plan.toDelete).push(agentId);
    }
  }
  return plan;
}

export interface GitHubPatMigrationReport {
  mode: GitHubPatMigrationMode;
  write: boolean;
  plan: GitHubPatMigrationPlan;
  undecryptable: string[];
  /** Agents written (copied, env copy deleted, or restored). */
  written: string[];
  /** Agents whose write rolled back. */
  failedAgents: string[];
}

/** The agents a write mode acts on. */
function targets(
  mode: GitHubPatMigrationMode,
  plan: GitHubPatMigrationPlan,
): string[] {
  if (mode === "apply") return plan.toCopy;
  if (mode === "delete-env") return plan.toDelete;
  if (mode === "rollback") return plan.toRestore;
  return [];
}

/** Process exit code for a finished report. */
export function gitHubPatMigrationExitCode(
  report: GitHubPatMigrationReport,
): number {
  const { mode, write, plan } = report;
  if (report.failedAgents.length > 0 || report.undecryptable.length > 0) {
    return 1;
  }
  const unrecorded =
    plan.toCopy.length + plan.differs.length + plan.refused.length;
  if (mode === "verify") return unrecorded > 0 ? 1 : 0;
  if (!write) return 0;
  if (mode === "apply") {
    return plan.differs.length + plan.refused.length > 0 ? 1 : 0;
  }
  // delete-env: env copies are left behind.
  if (mode === "delete-env") {
    return unrecorded + plan.keptEnv.length > 0 ? 1 : 0;
  }
  return 0;
}

const HEADINGS: Readonly<Record<GitHubPatMigrationMode, [string, string]>> = {
  "dry-run": ["DRY RUN (nothing written; add --apply to copy)", ""],
  apply: ["", "APPLIED (env PATs copied into the record and verified)"],
  verify: ["VERIFY (nothing written)", ""],
  "delete-env": [
    "DELETE PREVIEW (nothing written; add --apply to delete env copies)",
    "DELETED env copies (the record holds the values)",
  ],
  rollback: [
    "ROLLBACK PREVIEW (nothing written; add --apply to roll back)",
    "ROLLED BACK (env copies restored, record values deleted)",
  ],
};

const line = (label: string, agents: readonly string[]): string =>
  `${label}: ${agents.length} agent(s): ${agents.join(", ") || "(none)"}`;

/** Plain-text report. Counts and agent ids only. */
export function formatGitHubPatMigrationReport(
  report: GitHubPatMigrationReport,
): string {
  const { mode, write, plan } = report;
  const lines: string[] = [`${HEADINGS[mode][write ? 1 : 0]}:`];
  if (write) {
    lines.push(line("written", report.written));
  } else if (mode === "delete-env") {
    lines.push(line("env copies to delete", plan.toDelete));
  } else if (mode === "rollback") {
    lines.push(line("to restore", plan.toRestore));
  } else {
    lines.push(
      line(
        mode === "verify" ? "missing from the record" : "to copy",
        plan.toCopy,
      ),
    );
  }
  if (mode !== "rollback") {
    lines.push(line("same value in env and record", plan.inRecord));
    lines.push(line("only in the record", plan.recordOnly));
    lines.push(
      line("record differs from the env (both left as is)", plan.differs),
    );
    lines.push(line("refused, no brokered gh or git route", plan.refused));
    lines.push(
      line(
        "env copy kept, the runtime may not read the record (see --help)",
        plan.keptEnv,
      ),
    );
  }
  if (report.undecryptable.length > 0) {
    lines.push(line("undecryptable (skipped)", report.undecryptable));
  }
  if (report.failedAgents.length > 0) {
    lines.push(
      line("FAILED (rolled back, nothing written)", report.failedAgents),
    );
  }
  lines.push(gitHubPatMigrationExitCode(report) === 0 ? "OK" : "ATTENTION");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Database part
// ---------------------------------------------------------------------------

export interface GitHubPatMigrationOptions {
  crypto: TokenCrypto;
  routes: Pick<AgentCredentialRouteService, "list">;
  mode: GitHubPatMigrationMode;
  write: boolean;
  agentId?: string;
  runtimeReadsRecord: boolean;
}

interface State {
  agents: GitHubPatAgentState[];
  /** Agents with a PAT row that could not be decrypted; left alone. */
  undecryptable: string[];
}

/** Reads both stores and, for each agent holding a PAT, its env-copy blockers. */
async function readState(
  db: PrismaClient,
  options: GitHubPatMigrationOptions,
): Promise<State> {
  const scope = options.agentId ? { agentId: options.agentId } : {};
  const [envRows, recordRows] = await Promise.all([
    db.agentEnv.findMany({
      where: { ...scope, key: PAT, enabled: true },
      select: { agentId: true, value: true },
    }),
    db.agentRuntimeCredential.findMany({
      where: { ...scope, name: PAT },
      select: { agentId: true, valueEncrypted: true },
    }),
  ]);
  const undecryptable = new Set<string>();
  const decrypt = (agentId: string, stored: string): string | null => {
    try {
      return options.crypto.decrypt(stored) || null;
    } catch {
      undecryptable.add(agentId);
      return null;
    }
  };
  const env = new Map(
    envRows.map((r) => [r.agentId, decrypt(r.agentId, r.value)]),
  );
  const record = new Map(
    recordRows.map((r) => [r.agentId, decrypt(r.agentId, r.valueEncrypted)]),
  );
  const ids = [...new Set([...env.keys(), ...record.keys()])].filter(
    (id) => !undecryptable.has(id),
  );
  const rows = await db.agent.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      selfHosted: true,
      imageId: true,
      image: { select: { platformBaseVersion: true } },
    },
  });
  const agents: GitHubPatAgentState[] = [];
  for (const agent of rows) {
    // An unreadable route list counts as no route: the agent is refused.
    const routes = await options.routes.list(agent.id).catch(() => []);
    agents.push({
      agentId: agent.id,
      envPat: env.get(agent.id) ?? null,
      recordPat: record.get(agent.id) ?? null,
      blockers: patEnvCopyBlockers({
        selfHosted: agent.selfHosted,
        imageId: agent.imageId,
        platformBaseVersion: agent.image?.platformBaseVersion ?? null,
        routes,
      }),
    });
  }
  return { agents, undecryptable: [...undecryptable].sort() };
}

type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

/** The decrypted record and env values of one agent, read inside `tx`. */
async function readPats(tx: Tx, crypto: TokenCrypto, agentId: string) {
  const [envRow, recordRow] = await Promise.all([
    tx.agentEnv.findUnique({
      where: { agentId_key: { agentId, key: PAT } },
      select: { value: true, enabled: true },
    }),
    tx.agentRuntimeCredential.findUnique({
      where: { agentId_name: { agentId, name: PAT } },
      select: { valueEncrypted: true },
    }),
  ]);
  return {
    env: envRow?.enabled ? crypto.decrypt(envRow.value) : null,
    record: recordRow ? crypto.decrypt(recordRow.valueEncrypted) : null,
  };
}

function assertSame(a: string | null, b: string | null): void {
  if (a === null || b === null || !secretsEqual(a, b)) {
    throw new Error("verification failed");
  }
}

/** Copies the env value into the record. */
async function copyToRecord(tx: Tx, crypto: TokenCrypto, agentId: string) {
  const { env } = await readPats(tx, crypto, agentId);
  if (env === null) throw new Error("env value gone");
  // create, not upsert: a value stored since the scan is newer and fails this
  // agent instead of being overwritten.
  await tx.agentRuntimeCredential.create({
    data: {
      agentId,
      name: PAT,
      valueEncrypted: crypto.encrypt(env),
      updatedAt: new Date(),
    },
  });
  assertSame((await readPats(tx, crypto, agentId)).record, env);
}

/** Deletes the env copy the record holds, leaving the record value. */
async function deleteEnvCopy(tx: Tx, crypto: TokenCrypto, agentId: string) {
  const { env, record } = await readPats(tx, crypto, agentId);
  assertSame(record, env);
  await tx.agentEnv.deleteMany({
    where: { agentId, key: PAT, enabled: true },
  });
}

/** Moves the record value back into the env. */
async function restoreEnvCopy(tx: Tx, crypto: TokenCrypto, agentId: string) {
  const { record } = await readPats(tx, crypto, agentId);
  if (record === null) throw new Error("record value gone");
  const data = {
    value: crypto.encrypt(record),
    secret: true,
    source: "custom",
    enabled: true,
    updatedAt: new Date(),
  };
  await tx.agentEnv.upsert({
    where: { agentId_key: { agentId, key: PAT } },
    create: { agentId, key: PAT, ...data },
    update: data,
  });
  assertSame((await readPats(tx, crypto, agentId)).env, record);
  await tx.agentRuntimeCredential.deleteMany({
    where: { agentId, name: PAT },
  });
}

/** Runs one mode against the database. One agent's failure never stops the rest. */
export async function runGitHubPatMigration(
  db: PrismaClient,
  options: GitHubPatMigrationOptions,
): Promise<GitHubPatMigrationReport> {
  const { crypto, mode, write } = options;
  const state = await readState(db, options);
  const report: GitHubPatMigrationReport = {
    mode,
    write,
    plan: planGitHubPatMigration(state.agents, options),
    undecryptable: state.undecryptable,
    written: [],
    failedAgents: [],
  };
  if (!write) return report;
  const step =
    mode === "apply"
      ? copyToRecord
      : mode === "delete-env"
        ? deleteEnvCopy
        : restoreEnvCopy;
  for (const agentId of targets(mode, report.plan)) {
    try {
      await db.$transaction((tx) => step(tx, crypto, agentId));
      report.written.push(agentId);
    } catch {
      // The error is dropped on purpose: a driver error can echo a value.
      report.failedAgents.push(agentId);
    }
  }
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface GitHubPatMigrationCliDeps {
  /** Injected for tests; otherwise built from DATABASE_URL_SHIPWRIGHT_ADMIN. */
  db?: PrismaClient;
  /** Defaults to process.env.SHIPWRIGHT_ENCRYPTION_KEY. */
  keyHex?: string;
  /** Defaults to the admin's credential route service over `db`. */
  routes?: Pick<AgentCredentialRouteService, "list">;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export async function runGitHubPatMigrationCli(
  argv: string[],
  deps: GitHubPatMigrationCliDeps = {},
): Promise<number> {
  const out = deps.stdout ?? ((s) => console.log(s));
  const err = deps.stderr ?? ((s) => console.error(s));
  let db = deps.db;
  const ownsDb = db === undefined;
  try {
    const args = parseGitHubPatMigrationArgs(argv);
    if (args.help) {
      out(GITHUB_PAT_MIGRATION_USAGE);
      return 0;
    }
    const keyHex =
      "keyHex" in deps ? deps.keyHex : process.env.SHIPWRIGHT_ENCRYPTION_KEY;
    if (args.write && (!keyHex || !isValidKeyHex(keyHex))) {
      err(
        "REFUSED (nothing written): writes need a valid SHIPWRIGHT_ENCRYPTION_KEY (64 hex characters).",
      );
      return 2;
    }
    if (keyHex && !isValidKeyHex(keyHex)) {
      err(
        "REFUSED: SHIPWRIGHT_ENCRYPTION_KEY is set but is not 64 hex characters.",
      );
      return 2;
    }
    if (db === undefined) {
      const url = process.env.DATABASE_URL_SHIPWRIGHT_ADMIN;
      if (!url) {
        throw new GitHubPatMigrationUsageError(
          "DATABASE_URL_SHIPWRIGHT_ADMIN is not set",
        );
      }
      db = createAdminPrismaClient(url);
    }
    const crypto = makeSecretTokenCrypto({ key: keyHex, warn: () => {} });
    if (
      args.agentId &&
      !(await db.agent.findUnique({
        where: { id: args.agentId },
        select: { id: true },
      }))
    ) {
      throw new GitHubPatMigrationUsageError("no agent has that id");
    }
    const report = await runGitHubPatMigration(db, {
      crypto,
      routes: deps.routes ?? new AgentCredentialRouteService(db, crypto),
      mode: args.mode,
      write: args.write,
      agentId: args.agentId,
      runtimeReadsRecord: args.runtimeReadsRecord,
    });
    out(formatGitHubPatMigrationReport(report));
    // The one named agent was refused: nothing was written.
    const { refused, keptEnv } = report.plan;
    const blocked =
      args.mode === "delete-env" ? [...refused, ...keptEnv] : refused;
    if (args.agentId && args.write && args.mode !== "rollback") {
      if (blocked.includes(args.agentId)) {
        err("refused: this agent still needs the env copy. Nothing written.");
        return 2;
      }
    }
    return gitHubPatMigrationExitCode(report);
  } catch (e) {
    if (e instanceof GitHubPatMigrationUsageError) {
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
  runGitHubPatMigrationCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => {
      console.error("[migrate-github-pat-runtime-credential] failed");
      process.exit(3);
    },
  );
}
