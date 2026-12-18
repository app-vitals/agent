/**
 * admin/src/migrate-credential-route-sources.ts
 *
 * Operator CLI: moves each agent's credential routes from `agent-env:KEY` to
 * an encrypted `literal`, without rotating the value. Ships in the admin
 * image; usage is in docs/encryption-at-rest.md.
 *
 *   bun admin/src/migrate-credential-route-sources.ts                          # dry run (default)
 *   bun admin/src/migrate-credential-route-sources.ts --apply                  # copy, switch and verify
 *   bun admin/src/migrate-credential-route-sources.ts --apply --clear          # also remove the env var once no route uses it
 *   bun admin/src/migrate-credential-route-sources.ts --rollback               # preview the rollback
 *   bun admin/src/migrate-credential-route-sources.ts --rollback --apply       # route back to agent-env:KEY, env var re-set
 *
 * An `agent-env:KEY` route whose KEY is an allowlisted runtime credential
 * (SLACK_BOT_TOKEN, GROQ_API_KEY, ELEVENLABS_API_KEY) is switched to the
 * matching `platform:NAME` source (slack-bot, groq, elevenlabs) instead of a
 * literal: no value is copied, the admin resolves it from the runtime record
 * and then the env bundle, and the env var is never cleared. Rollback points
 * such a route back at `agent-env:KEY`.
 *
 * The current admin and runtime no longer serve `agent-env:KEY` routes, and a
 * rolled-back route drops its stored literal. `--rollback --apply` is only for
 * going back to an image that still serves them; it prints a warning to say so.
 *
 * A migrated route keeps its former env key in `sourceRef` (unused for a
 * literal) as the rollback marker. Rollback acts only on literal routes that
 * carry it; editing a route through the API drops the marker, which makes the
 * route a plain literal that rollback leaves alone. Rollback re-sets the env
 * var from the stored literal whether or not it was cleared since.
 *
 * --clear removes a custom env row; a template-sourced row becomes a disabled
 * custom tombstone with a blanked value (as AgentEnvService.deleteKey), so a
 * later template reconcile does not bring the credential back. It never
 * clears a platform token var (PLATFORM_CREDENTIAL_SOURCES[*].tokenVar): the
 * generated task-store, admin and chat routes read those through the env, so
 * removing one would leave a platform route with no value.
 *
 * Until --clear removes it, the env var stays set and reaches child processes
 * as it is: a literal route has no token var, so child-env no longer swaps it
 * for the broker placeholder.
 *
 * Reads DATABASE_URL_SHIPWRIGHT_ADMIN and SHIPWRIGHT_ENCRYPTION_KEY. Exit
 * codes: 0 done (or nothing to do), 1 an agent failed or a value could not be
 * read, 2 usage error or refused (nothing written), 3 unexpected error.
 *
 * No stored value is ever printed or logged, and no caught error message is
 * printed (a driver error can echo a value): output carries counts, agent ids
 * and env key names only.
 */

import { parseArgs } from "node:util";
import {
  customPlatformNameForKey,
  PLATFORM_CREDENTIAL_SOURCES,
} from "@app-vitals/agent-lib/credential-source";
import type { PrismaClient } from "../prisma/client/client.ts";
import { isValidKeyHex } from "./crypto.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { makeSecretTokenCrypto, type TokenCrypto } from "./token-crypto.ts";

export const ROUTE_MIGRATION_USAGE: string = `Move credential routes from agent-env:KEY to an encrypted literal.

Usage:
  migrate-credential-route-sources                         dry run (default, writes nothing)
  migrate-credential-route-sources --apply                 copy each env value into the route as a literal, switch, verify
  migrate-credential-route-sources --apply --clear         also remove the env var once no agent-env route uses it
  migrate-credential-route-sources --clear                 preview of --apply --clear (writes nothing)
  migrate-credential-route-sources --rollback              preview the rollback (writes nothing)
  migrate-credential-route-sources --rollback --apply      route back to agent-env:KEY, re-set the env var from the literal
  --agent ID                                               limit to one agent (any mode)

--rollback --apply only makes sense together with a downgrade to an admin and
runtime that still serve agent-env:KEY routes: this version never serves them,
and the rolled-back route no longer holds the literal.

Values are copied as they are, never rotated. Clearing is only done when asked
and only for a key no remaining agent-env route uses; a platform token var
(read by the generated task-store, admin and chat routes) is never cleared.
Until --clear removes it, a migrated key's env var stays set and is passed to
child processes unmasked (a literal route has no token var to mask). Output
carries counts, agent ids and env key names only, never a value.

Writes need a valid SHIPWRIGHT_ENCRYPTION_KEY (64 hex characters).
Reads DATABASE_URL_SHIPWRIGHT_ADMIN. See docs/encryption-at-rest.md.
Exit codes: 0 done, 1 an agent failed or a value could not be read,
2 usage error or refused (nothing written), 3 unexpected error.`;

/** Printed (stderr) on `--rollback --apply`; see ROUTE_MIGRATION_USAGE. */
export const ROUTE_ROLLBACK_WARNING: string =
  "warning: rolled-back routes use agent-env:KEY, which this admin and runtime no longer serve; only roll back together with a downgrade to an image that still serves them.";

export class RouteMigrationUsageError extends Error {}

/**
 * Env vars the generated platform routes (task-store, admin, chat) read. They
 * are never cleared: those routes are not stored, so the agent-env route count
 * cannot see that they still use the key.
 */
const PLATFORM_TOKEN_VARS: ReadonlySet<string> = new Set(
  Object.values(PLATFORM_CREDENTIAL_SOURCES).map((p) => p.tokenVar),
);

export type RouteMigrationMode = "migrate" | "rollback";

export interface RouteMigrationArgs {
  mode: RouteMigrationMode;
  /** Actually write (--apply). */
  write: boolean;
  /** Remove env vars no agent-env route uses any more. */
  clear: boolean;
  agentId?: string;
  help: boolean;
}

/** Parses argv. Throws RouteMigrationUsageError on anything unknown or conflicting. */
export function parseRouteMigrationArgs(argv: string[]): RouteMigrationArgs {
  let values: {
    apply?: boolean;
    clear?: boolean;
    rollback?: boolean;
    agent?: string;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        apply: { type: "boolean", default: false },
        clear: { type: "boolean", default: false },
        rollback: { type: "boolean", default: false },
        agent: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    // The parser's message can echo the offending argument; keep it out.
    throw new RouteMigrationUsageError("unknown or malformed option");
  }
  if (values.rollback && values.clear) {
    throw new RouteMigrationUsageError(
      "--clear cannot be combined with --rollback",
    );
  }
  return {
    mode: values.rollback ? "rollback" : "migrate",
    write: values.apply === true,
    clear: values.clear === true,
    agentId: values.agent === "" ? undefined : values.agent,
    help: values.help === true,
  };
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export interface RouteRow {
  id: string;
  agentId: string;
  sourceKind: string;
  sourceRef: string | null;
  literalEncrypted: string | null;
}

export interface EnvRow {
  agentId: string;
  key: string;
  /** Decrypted, or null when it could not be decrypted. */
  value: string | null;
  enabled: boolean;
}

export interface AgentRoutePlan {
  /** Routes to switch to a literal: route id -> env key. */
  migrate: Map<string, string>;
  /** Routes to switch to a platform source: route id -> platform name. */
  convert: Map<string, string>;
  /** Rollback: platform routes back to agent-env: route id -> env key. */
  revert: Map<string, string>;
  /** Routes whose env var is unset, empty or unreadable (left alone). */
  unresolvable: number;
  /** Env keys to remove: only with clear, and only when no agent-env route is left on them. */
  clear: string[];
  /** Rollback: route id -> env key. */
  restore: Map<string, string>;
  /** Rollback: env key -> value to set. Empty on a conflict. */
  restoreValues: Map<string, string>;
}

/** Plans one agent's routes against its env rows. Pure; takes decrypted literals. */
export function planAgentRoutes(
  routes: RouteRow[],
  envs: EnvRow[],
  literals: ReadonlyMap<string, string | null>,
  mode: RouteMigrationMode,
  clear: boolean,
): AgentRoutePlan {
  const plan: AgentRoutePlan = {
    migrate: new Map(),
    convert: new Map(),
    revert: new Map(),
    unresolvable: 0,
    clear: [],
    restore: new Map(),
    restoreValues: new Map(),
  };
  const envByKey = new Map(envs.map((e) => [e.key, e]));
  if (mode === "rollback") {
    for (const r of routes) {
      if (r.sourceKind === "platform" && r.sourceRef) {
        const key = PLATFORM_CREDENTIAL_SOURCES[r.sourceRef]?.runtimeCredential;
        // Only routes whose env key is still in the bundle: a user-created
        // platform route has no bundle value, and agent-env reads only it.
        if (
          key &&
          Object.hasOwn(PLATFORM_CREDENTIAL_SOURCES, r.sourceRef) &&
          envByKey.get(key)?.value
        ) {
          plan.revert.set(r.id, key);
        }
        continue;
      }
      if (r.sourceKind !== "literal" || !r.sourceRef) continue;
      const value = literals.get(r.id);
      if (!value) {
        plan.unresolvable++;
        continue;
      }
      const seen = plan.restoreValues.get(r.sourceRef);
      if (seen !== undefined && seen !== value) {
        // Two routes disagree on one key: restore nothing for this agent.
        plan.unresolvable += plan.restore.size + 1;
        plan.restore.clear();
        plan.restoreValues.clear();
        return plan;
      }
      plan.restore.set(r.id, r.sourceRef);
      plan.restoreValues.set(r.sourceRef, value);
    }
    return plan;
  }
  const stillOnEnv = new Set<string>();
  for (const r of routes) {
    if (r.sourceKind !== "agent-env" || !r.sourceRef) continue;
    const platformName = customPlatformNameForKey(r.sourceRef);
    if (platformName) {
      plan.convert.set(r.id, platformName);
      continue;
    }
    const env = envByKey.get(r.sourceRef);
    if (env?.enabled && env.value) plan.migrate.set(r.id, r.sourceRef);
    else {
      plan.unresolvable++;
      stillOnEnv.add(r.sourceRef);
    }
  }
  if (clear) {
    // A key is cleared once every route that named it is (or will be) a
    // literal. Keys named by an unresolvable route stay, and so do the
    // platform token vars the generated routes read.
    const migratedKeys = new Set<string>(plan.migrate.values());
    for (const r of routes) {
      if (r.sourceKind === "literal" && r.sourceRef)
        migratedKeys.add(r.sourceRef);
    }
    plan.clear = [...migratedKeys]
      .filter(
        (k) =>
          !stillOnEnv.has(k) &&
          !PLATFORM_TOKEN_VARS.has(k) &&
          envByKey.get(k)?.enabled,
      )
      .sort();
  }
  return plan;
}

export interface RouteMigrationReport {
  mode: RouteMigrationMode;
  write: boolean;
  clear: boolean;
  /** Per agent plan, agents with nothing to do omitted. */
  plans: Map<string, AgentRoutePlan>;
  /** Agents whose routes or env rows could not be decrypted (left alone). */
  undecryptable: string[];
  routesWritten: number;
  envsCleared: number;
  envsRestored: number;
  failedAgents: string[];
}

/** Process exit code for a finished report. */
export function routeMigrationExitCode(report: RouteMigrationReport): number {
  const unresolvable = [...report.plans.values()].some(
    (p) => p.unresolvable > 0,
  );
  return report.failedAgents.length > 0 ||
    report.undecryptable.length > 0 ||
    unresolvable
    ? 1
    : 0;
}

const ids = (xs: Iterable<string>): string =>
  [...xs].sort().join(", ") || "(none)";

function sumOf(
  report: RouteMigrationReport,
  f: (p: AgentRoutePlan) => number,
): number {
  let n = 0;
  for (const p of report.plans.values()) n += f(p);
  return n;
}

/** Plain-text report. Counts, agent ids and env key names only. */
export function formatRouteMigrationReport(
  report: RouteMigrationReport,
): string {
  const lines: string[] = [];
  const agentsWith = (f: (p: AgentRoutePlan) => number): string[] =>
    [...report.plans].filter(([, p]) => f(p) > 0).map(([a]) => a);
  const ok = (a: string) => !report.failedAgents.includes(a);
  if (report.mode === "migrate") {
    const routeCount = (p: AgentRoutePlan) => p.migrate.size + p.convert.size;
    const routes = sumOf(report, routeCount);
    const withRoutes = agentsWith(routeCount);
    if (report.write) {
      lines.push(
        "APPLIED (env values copied into the routes as literals and verified):",
      );
      lines.push(
        `switched: ${report.routesWritten} route(s) for ${withRoutes.filter(ok).length} agent(s): ${ids(withRoutes.filter(ok))}`,
      );
      if (report.clear) {
        lines.push(`env vars cleared: ${report.envsCleared}`);
      }
    } else {
      lines.push(
        `DRY RUN (nothing written; add --apply to switch${report.clear ? " and clear" : ""}):`,
      );
      lines.push(
        `to switch: ${routes} route(s) for ${withRoutes.length} agent(s): ${ids(withRoutes)}`,
      );
      if (report.clear) {
        lines.push(
          `env vars to clear: ${sumOf(report, (p) => p.clear.length)} for ${agentsWith((p) => p.clear.length).length} agent(s): ${ids(agentsWith((p) => p.clear.length))}`,
        );
      }
    }
  } else {
    const routeCount = (p: AgentRoutePlan) => p.restore.size + p.revert.size;
    const routes = sumOf(report, routeCount);
    const withRoutes = agentsWith(routeCount);
    if (report.write) {
      lines.push(
        "ROLLED BACK (routes point at agent-env:KEY again, env vars re-set from the literals):",
      );
      lines.push(
        `restored: ${report.routesWritten} route(s), ${report.envsRestored} env var(s) for ${withRoutes.filter(ok).length} agent(s): ${ids(withRoutes.filter(ok))}`,
      );
    } else {
      lines.push(
        "ROLLBACK PREVIEW (nothing written; add --apply to roll back):",
      );
      lines.push(
        `to restore: ${routes} route(s) for ${withRoutes.length} agent(s): ${ids(withRoutes)}`,
      );
    }
  }
  if (
    report.mode === "migrate" &&
    !report.clear &&
    sumOf(report, (p) => p.migrate.size) > 0
  ) {
    lines.push(
      "note: the env vars stay set and reach child processes unmasked until --clear removes them",
    );
  }
  const unresolvable = sumOf(report, (p) => p.unresolvable);
  if (unresolvable > 0) {
    lines.push(
      `skipped (no readable value): ${unresolvable} route(s) for agent(s): ${ids(agentsWith((p) => p.unresolvable))}`,
    );
  }
  if (report.undecryptable.length > 0) {
    lines.push(
      `undecryptable (skipped): ${report.undecryptable.length} agent(s): ${ids(report.undecryptable)}`,
    );
  }
  for (const agentId of report.failedAgents) {
    lines.push(
      `FAILED (rolled back, nothing written for it): agent ${agentId}`,
    );
  }
  lines.push(
    routeMigrationExitCode(report) === 0
      ? "OK"
      : "ATTENTION: a route was skipped, or an agent failed or could not be decrypted.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Database part
// ---------------------------------------------------------------------------

export interface RouteMigrationOptions {
  crypto: TokenCrypto;
  mode: RouteMigrationMode;
  write: boolean;
  clear: boolean;
  agentId?: string;
}

const tryDecrypt = (
  crypto: TokenCrypto,
  stored: string | null,
): string | null => {
  if (stored === null) return null;
  try {
    return crypto.decrypt(stored);
  } catch {
    return null;
  }
};

/** Runs one mode against the database. Never throws for a single agent's failure. */
export async function runRouteMigration(
  db: PrismaClient,
  options: RouteMigrationOptions,
): Promise<RouteMigrationReport> {
  const { crypto, mode, clear } = options;
  const scope = options.agentId ? { agentId: options.agentId } : {};
  const routeRows = await db.agentCredentialRoute.findMany({
    where: {
      ...scope,
      sourceKind: {
        in:
          mode === "rollback"
            ? ["literal", "platform"]
            : ["agent-env", "literal"],
      },
    },
    select: {
      id: true,
      agentId: true,
      sourceKind: true,
      sourceRef: true,
      literalEncrypted: true,
    },
    orderBy: [{ agentId: "asc" }, { id: "asc" }],
  });
  // Rollback needs the bundle too: a platform route reverts to agent-env only
  // while its runtime credential key still holds a value there.
  const envKeys = new Set<string>();
  for (const r of routeRows) {
    if (mode === "rollback") {
      const k =
        r.sourceKind === "platform" &&
        r.sourceRef &&
        Object.hasOwn(PLATFORM_CREDENTIAL_SOURCES, r.sourceRef)
          ? PLATFORM_CREDENTIAL_SOURCES[r.sourceRef]?.runtimeCredential
          : undefined;
      if (k) envKeys.add(k);
    } else envKeys.add(r.sourceRef ?? "");
  }
  const envRows = await db.agentEnv.findMany({
    where: { ...scope, key: { in: [...envKeys] } },
    select: { agentId: true, key: true, value: true, enabled: true },
  });

  const byAgent = new Map<string, RouteRow[]>();
  for (const r of routeRows)
    byAgent.set(r.agentId, [...(byAgent.get(r.agentId) ?? []), r]);

  const report: RouteMigrationReport = {
    mode,
    write: options.write,
    clear,
    plans: new Map(),
    undecryptable: [],
    routesWritten: 0,
    envsCleared: 0,
    envsRestored: 0,
    failedAgents: [],
  };

  for (const [agentId, routes] of byAgent) {
    const envs: EnvRow[] = envRows
      .filter((e) => e.agentId === agentId)
      .map((e) => ({
        agentId,
        key: e.key,
        value: tryDecrypt(crypto, e.value),
        enabled: e.enabled,
      }));
    const literals = new Map<string, string | null>();
    let unreadable = false;
    for (const r of routes) {
      if (r.sourceKind !== "literal" || !r.sourceRef) continue;
      const v = tryDecrypt(crypto, r.literalEncrypted);
      literals.set(r.id, v);
      if (r.literalEncrypted !== null && v === null) unreadable = true;
    }
    if (unreadable) {
      report.undecryptable.push(agentId);
      continue;
    }
    const plan = planAgentRoutes(routes, envs, literals, mode, clear);
    const hasWork =
      plan.migrate.size +
        plan.convert.size +
        plan.revert.size +
        plan.clear.length +
        plan.restore.size +
        plan.unresolvable >
      0;
    if (hasWork) report.plans.set(agentId, plan);
    if (!options.write) continue;

    try {
      if (mode === "migrate") {
        const values = new Map(envs.map((e) => [e.key, e.value]));
        await db.$transaction(async (tx) => {
          const now = new Date();
          for (const [routeId, key] of plan.migrate) {
            const value = values.get(key) as string;
            await tx.agentCredentialRoute.update({
              where: { id: routeId },
              data: {
                sourceKind: "literal",
                // The former key stays as the rollback marker.
                sourceRef: key,
                literalEncrypted: crypto.encrypt(value),
                updatedAt: now,
              },
            });
          }
          for (const [routeId, name] of plan.convert) {
            await tx.agentCredentialRoute.update({
              where: { id: routeId },
              data: {
                sourceKind: "platform",
                sourceRef: name,
                literalEncrypted: null,
                updatedAt: now,
              },
            });
          }
          const back = await tx.agentCredentialRoute.findMany({
            where: { id: { in: [...plan.migrate.keys()] } },
            select: { id: true, sourceKind: true, literalEncrypted: true },
          });
          for (const [routeId, key] of plan.migrate) {
            const row = back.find((r) => r.id === routeId);
            if (
              !row ||
              row.sourceKind !== "literal" ||
              !row.literalEncrypted ||
              crypto.decrypt(row.literalEncrypted) !== values.get(key)
            ) {
              throw new Error("verification failed");
            }
          }
          for (const key of plan.clear) {
            // Re-check inside the transaction: never clear a key a route
            // still names, stored or generated (platform token vars).
            if (PLATFORM_TOKEN_VARS.has(key)) continue;
            const left = await tx.agentCredentialRoute.count({
              where: { agentId, sourceKind: "agent-env", sourceRef: key },
            });
            if (left > 0) continue;
            // As AgentEnvService.deleteKey: a custom row is removed, a
            // template row becomes a disabled custom tombstone so a later
            // template reconcile does not re-create it. The tombstone's
            // value is blanked so the credential is not left behind.
            const removed = await tx.agentEnv.deleteMany({
              where: { agentId, key, source: "custom", enabled: true },
            });
            const tombstoned = await tx.agentEnv.updateMany({
              where: { agentId, key, source: "template" },
              data: {
                enabled: false,
                source: "custom",
                value: crypto.encrypt(""),
                updatedAt: now,
              },
            });
            if (removed.count + tombstoned.count > 0) report.envsCleared++;
          }
        });
        report.routesWritten += plan.migrate.size + plan.convert.size;
      } else {
        await db.$transaction(async (tx) => {
          const now = new Date();
          for (const [key, value] of plan.restoreValues) {
            const stored = crypto.encrypt(value);
            await tx.agentEnv.upsert({
              where: { agentId_key: { agentId, key } },
              create: {
                agentId,
                key,
                value: stored,
                secret: true,
                source: "custom",
                updatedAt: now,
              },
              update: {
                value: stored,
                secret: true,
                source: "custom",
                enabled: true,
                updatedAt: now,
              },
            });
          }
          const back = await tx.agentEnv.findMany({
            where: { agentId, key: { in: [...plan.restoreValues.keys()] } },
            select: { key: true, value: true },
          });
          for (const [key, value] of plan.restoreValues) {
            const row = back.find((r) => r.key === key);
            if (!row || crypto.decrypt(row.value) !== value) {
              throw new Error("verification failed");
            }
          }
          for (const [routeId, key] of plan.revert) {
            await tx.agentCredentialRoute.update({
              where: { id: routeId },
              data: {
                sourceKind: "agent-env",
                sourceRef: key,
                literalEncrypted: null,
                updatedAt: now,
              },
            });
          }
          for (const [routeId, key] of plan.restore) {
            await tx.agentCredentialRoute.update({
              where: { id: routeId },
              data: {
                sourceKind: "agent-env",
                sourceRef: key,
                literalEncrypted: null,
                updatedAt: now,
              },
            });
          }
        });
        report.routesWritten += plan.restore.size + plan.revert.size;
        report.envsRestored += plan.restoreValues.size;
      }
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

export interface RouteMigrationCliDeps {
  /** Injected for tests; otherwise built from DATABASE_URL_SHIPWRIGHT_ADMIN. */
  db?: PrismaClient;
  /** Defaults to process.env.SHIPWRIGHT_ENCRYPTION_KEY. */
  keyHex?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export async function runRouteMigrationCli(
  argv: string[],
  deps: RouteMigrationCliDeps = {},
): Promise<number> {
  const out = deps.stdout ?? ((s) => console.log(s));
  const err = deps.stderr ?? ((s) => console.error(s));
  let db = deps.db;
  const ownsDb = db === undefined;
  try {
    const args = parseRouteMigrationArgs(argv);
    if (args.help) {
      out(ROUTE_MIGRATION_USAGE);
      return 0;
    }
    const keyHex =
      "keyHex" in deps ? deps.keyHex : process.env.SHIPWRIGHT_ENCRYPTION_KEY;
    if (!keyHex || !isValidKeyHex(keyHex)) {
      // Reads decrypt too, so a key is needed in every mode.
      err(
        "REFUSED (nothing written): needs a valid SHIPWRIGHT_ENCRYPTION_KEY (64 hex characters).",
      );
      return 2;
    }
    if (db === undefined) {
      const url = process.env.DATABASE_URL_SHIPWRIGHT_ADMIN;
      if (!url) {
        throw new RouteMigrationUsageError(
          "DATABASE_URL_SHIPWRIGHT_ADMIN is not set",
        );
      }
      db = createAdminPrismaClient(url);
    }
    if (args.mode === "rollback" && args.write) err(ROUTE_ROLLBACK_WARNING);
    const crypto = makeSecretTokenCrypto({ key: keyHex, warn: () => {} });
    const report = await runRouteMigration(db, {
      crypto,
      mode: args.mode,
      write: args.write,
      clear: args.clear,
      agentId: args.agentId,
    });
    out(formatRouteMigrationReport(report));
    return routeMigrationExitCode(report);
  } catch (e) {
    if (e instanceof RouteMigrationUsageError) {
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
  runRouteMigrationCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => {
      console.error("[migrate-credential-route-sources] failed");
      process.exit(3);
    },
  );
}
