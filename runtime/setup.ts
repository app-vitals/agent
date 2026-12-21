/**
 * agent/src/runtime/setup.ts
 * Workspace bootstrapping — directory scaffolding, file seeding, plugin installation.
 *
 * Safe to call on every agent startup:
 * - Identity/config files are seeded once using wx semantics (user edits preserved)
 * - Plugin installs are idempotent (exit 0 when already present / already at latest)
 */

import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentPlugin } from "@app-vitals/agent-admin";
import {
  RUNTIME_ONLY_ENV_VARS,
  RUNTIME_SCOPED_ENV_VARS,
} from "@app-vitals/agent-lib/child-env";
import {
  resolveDefaultSpecialtyName,
  resolveSpecialtiesDir,
} from "@app-vitals/agent-lib/default-specialty";
import { SPECIALIST_TYPE } from "@app-vitals/agent-lib/specialist-type";
import { githubOwnerOfSource, githubRepoSlugOfSource } from "./gh-helpers.ts";

// ---------------------------------------------------------------------------
// Template loading
// ---------------------------------------------------------------------------

// Templates live in a `workspace/` directory next to the runtime source: two
// levels up in the monorepo (agent/src/runtime -> agent/workspace) and beside
// this file in the extracted layout (runtime/workspace). Probe for whichever exists.
const WORKSPACE_TEMPLATE_DIR =
  [
    join(import.meta.dir, "workspace"),
    join(import.meta.dir, "..", "..", "workspace"),
  ].find((dir) => existsSync(dir)) ??
  join(import.meta.dir, "..", "..", "workspace");

// Repo root — two levels up from agent/src/. In Docker this is /app; on the Pi
// it resolves to the checkout root. Uses a local marketplace so plugins are always
// available regardless of whether the GitHub repo is accessible.
const DEFAULT_SHIPWRIGHT_REPO_ROOT = join(import.meta.dir, "..", "..", "..");

/**
 * The repo root used for the built-in marketplace and specialty lookup.
 * `SHIPWRIGHT_REPO_ROOT` overrides the computed default (which resolves to `/`
 * in the platform image layout); unset or empty keeps the computed default.
 */
export function resolveShipwrightRepoRoot(
  env: Record<string, string | undefined> = process.env,
): string {
  return env.SHIPWRIGHT_REPO_ROOT || DEFAULT_SHIPWRIGHT_REPO_ROOT;
}

// The persona templates a type's templatesDir must provide or it is not usable.
// Everything else (VOICE, mise, requirements, BOOTSTRAP) falls back per file to
// the built-in workspace/ dir, and SPECIALTY.md.template is optional (ARD-6.2).
const REQUIRED_TEMPLATES: readonly string[] = [
  "CLAUDE.md.template",
  "SOUL.md.template",
  "IDENTITY.md.template",
];

/**
 * Resolves the workspace template directory for a specialty (ARD-6.1).
 *
 * A type's templates live at `<specialtiesDir>/<specialty>/templates/`, where
 * specialtiesDir is SHIPWRIGHT_SPECIALTIES_DIR or the shipped `agent-types/`
 * (shared helper: @app-vitals/agent-lib/default-specialty). The built-in
 * specialist type additionally resolves its record's `templatesDir`
 * (lib/specialist-type.ts) against the repo root. An absent type resolves as
 * the default type (`specialist`, or SHIPWRIGHT_DEFAULT_AGENT_TYPE). Returns
 * the built-in (generic) workspace/ dir for any type that does not resolve
 * (the directory is missing or lacks a required template), logging a warning.
 * An unknown requested type first falls back to the default type's templates
 * (with a warning) before the built-in dir. Never throws: a template lookup
 * must not fail boot.
 */
export function resolveTemplatesDir(
  requestedType: string | undefined,
  repoRootOverride?: string,
  warn: (message: string) => void = (m) => console.warn(m),
  env: Record<string, string | undefined> = process.env,
): string {
  const repoRoot = repoRootOverride ?? resolveShipwrightRepoRoot(env);
  const defaultSpecialty = resolveDefaultSpecialtyName(env);
  const specialty = requestedType || defaultSpecialty;
  const specialtiesDir = resolveSpecialtiesDir(env);

  const lookup = (name: string): string => {
    const candidates = [join(specialtiesDir, name, "templates")];
    if (name === SPECIALIST_TYPE.name) {
      candidates.push(resolve(repoRoot, SPECIALIST_TYPE.templatesDir));
    }
    const dir =
      candidates.find((candidate) => existsSync(candidate)) ??
      (candidates[0] as string);
    if (!statSync(dir).isDirectory()) {
      throw new Error(`${dir} is not a directory`);
    }
    const missing = REQUIRED_TEMPLATES.filter(
      (file) => !existsSync(join(dir, file)),
    );
    if (missing.length > 0) {
      throw new Error(`${dir} is missing templates: ${missing.join(", ")}`);
    }
    return dir;
  };

  try {
    return lookup(specialty);
  } catch (err) {
    if (specialty !== defaultSpecialty) {
      warn(
        `[setup] could not resolve workspace templates for specialty "${specialty}" ` +
          `(${(err as Error).message}) — falling back to the default type "${defaultSpecialty}"`,
      );
      try {
        return lookup(defaultSpecialty);
      } catch (defaultErr) {
        warn(
          `[setup] could not resolve workspace templates for default specialty "${defaultSpecialty}" ` +
            `(${(defaultErr as Error).message}) — falling back to the built-in workspace templates`,
        );
        return WORKSPACE_TEMPLATE_DIR;
      }
    }
    warn(
      `[setup] could not resolve workspace templates for specialty "${specialty}" ` +
        `(${(err as Error).message}) — falling back to the built-in workspace templates`,
    );
    return WORKSPACE_TEMPLATE_DIR;
  }
}

/**
 * Reads a template file from `dir` (the built-in workspace/ dir by default).
 * Throws clearly if the file is missing so deployment failures are loud.
 */
function readTemplate(
  name: string,
  dir: string = WORKSPACE_TEMPLATE_DIR,
): string {
  const path = join(dir, name);
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Error(
      `Missing workspace template: ${path}. The runtime ships no product ` +
        "templates of its own: set SHIPWRIGHT_SPECIALTIES_DIR to a directory " +
        "of specialties and SHIPWRIGHT_DEFAULT_AGENT_TYPE to the specialty " +
        "whose templates/ directory provides it.",
    );
  }
}

/** Reads `name` from `dir`, falling back to the built-in workspace/ dir when `dir` lacks it. */
function readOptionalTemplate(name: string, dir: string): string {
  return readTemplate(
    name,
    existsSync(join(dir, name)) ? dir : WORKSPACE_TEMPLATE_DIR,
  );
}

// ---------------------------------------------------------------------------
// Workspace state
// ---------------------------------------------------------------------------

interface WorkspaceState {
  version: 1;
  bootstrapSeededAt?: string;
  setupCompletedAt?: string;
}

/**
 * Loads workspace state from $AGENT_HOME/workspace-state.json.
 * Returns { version: 1 } when the file is absent or corrupted.
 */
export function loadState(home: string): WorkspaceState {
  const statePath = join(home, "workspace-state.json");
  if (!existsSync(statePath)) {
    return { version: 1 };
  }
  const raw = readFileSync(statePath, "utf8");
  try {
    return JSON.parse(raw) as WorkspaceState;
  } catch {
    // Corrupted or truncated file (e.g., partial write from a prior crash) —
    // fall back to defaults so startup is never blocked.
    return { version: 1 };
  }
}

/**
 * Saves workspace state to $AGENT_HOME/workspace-state.json.
 */
export function saveState(home: string, state: WorkspaceState): void {
  const statePath = join(home, "workspace-state.json");
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

// ---------------------------------------------------------------------------
// File seeding
// ---------------------------------------------------------------------------

/**
 * Writes content to path using exclusive-create flag (wx).
 * Silently skips if the file already exists.
 * Rethrows any other error.
 */
export function seedFile(path: string, content: string): void {
  try {
    writeFileSync(path, content, { flag: "wx", encoding: "utf8" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// New workspace detection
// ---------------------------------------------------------------------------

/**
 * Returns true only when ALL of these markers are absent from the workspace dir:
 * - IDENTITY.md
 * - SOUL.md
 * - memory/ directory
 * - .git directory
 */
export function isNewWorkspace(home: string): boolean {
  const workspaceDir = join(home, "workspace");

  if (existsSync(join(workspaceDir, "IDENTITY.md"))) return false;
  if (existsSync(join(workspaceDir, "SOUL.md"))) return false;

  const memoryPath = join(workspaceDir, "memory");
  if (existsSync(memoryPath)) {
    try {
      if (statSync(memoryPath).isDirectory()) return false;
    } catch {
      // stat error — treat as absent
    }
  }

  const gitPath = join(workspaceDir, ".git");
  if (existsSync(gitPath)) {
    try {
      if (statSync(gitPath).isDirectory()) return false;
    } catch {
      // stat error — treat as absent
    }
  }

  return true;
}

// ---------------------------------------------------------------------------
// Baked marketplace discovery
// ---------------------------------------------------------------------------

/**
 * Convention root for derived-image marketplaces:
 *   /opt/shipwright/marketplaces/<name>/
 *
 * To ship a private marketplace with a derived image, place a directory
 * containing `.claude-plugin/marketplace.json` under this root:
 *
 *   /opt/shipwright/marketplaces/
 *     my-org-plugins/
 *       .claude-plugin/
 *         marketplace.json   ← required; triggers discovery
 *         plugin.json        ← optional plugin metadata
 *       ...
 *
 * The harness registers each discovered marketplace at boot via
 * `claude plugin marketplace add <dir>` before the built-in shipwright
 * marketplace. Plugin selection is still controlled by the AgentPlugin table —
 * adding a marketplace makes its plugins available but does not install them.
 *
 * Baked marketplaces need no env var or DB row: they are an IMAGE property, and
 * the admin lists them read-only (reported at boot). Remote marketplaces are
 * separate: they live in the `AgentMarketplace` table and arrive in the config
 * bundle. A baked marketplace of the same name wins over a remote row.
 */
export const BAKED_MARKETPLACES_ROOT: string = "/opt/shipwright/marketplaces";

/**
 * Scans `conventionRoot` for directories that contain a
 * `.claude-plugin/marketplace.json` file and returns their absolute paths.
 *
 * Returns an empty array when:
 * - `conventionRoot` is an empty string
 * - `conventionRoot` does not exist on disk
 * - no subdirectory contains `.claude-plugin/marketplace.json`
 *
 * Non-throwing — all errors are handled internally.
 */
export function discoverBakedMarketplaces(conventionRoot: string): string[] {
  if (!conventionRoot) return [];
  if (!existsSync(conventionRoot)) return [];

  let entries: string[];
  try {
    entries = readdirSync(conventionRoot);
  } catch {
    return [];
  }

  const result: string[] = [];
  for (const entry of entries) {
    const dirPath = join(conventionRoot, entry);
    const marketplaceJson = join(dirPath, ".claude-plugin", "marketplace.json");
    if (existsSync(marketplaceJson)) {
      result.push(dirPath);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Plugin install
// ---------------------------------------------------------------------------

type ExecFn = (
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  },
) => Promise<{ stdout: string; exitCode: number }>;

/**
 * Spawn env for `claude plugin ...` commands. Copies process.env at call time,
 * drops the runtime-only secrets, both agent API keys and the Codex
 * credentials/home (the plugin commands need none of them), then layers `extra` last. Deliberately not buildChildEnv,
 * which maps the tools key and logs when it is absent.
 */
export function pluginEnv(
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of RUNTIME_ONLY_ENV_VARS) delete env[key];
  delete env.SHIPWRIGHT_AGENT_API_KEY;
  delete env.SHIPWRIGHT_AGENT_TOOLS_API_KEY;
  for (const key of RUNTIME_SCOPED_ENV_VARS.codex) delete env[key];
  return { ...env, ...extra };
}

/** Max wall time for one subprocess before it is killed (5 minutes). */
const DEFAULT_EXEC_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Max wall time for a `mise install` (30 minutes).
 *
 * @deprecated Startup no longer runs `mise install`; tools install on demand.
 * Kept so the exported surface stays additive-only.
 */
export const MISE_INSTALL_TIMEOUT_MS = 30 * 60 * 1000;

export interface DefaultExecOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export async function defaultExec(
  cmd: string,
  args: string[],
  opts: DefaultExecOptions,
): Promise<{ stdout: string; exitCode: number }> {
  // env: process.env is required — Bun.spawn otherwise snapshots env at Bun
  // startup and misses runtime mutations (MISE_CACHE_DIR, etc.).
  const proc = Bun.spawn([cmd, ...args], {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  // Bound the run: a hung subprocess must not block callers (e.g. the
  // single-flight config sync) forever.
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS);
  try {
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    return { stdout, exitCode: timedOut ? 124 : (proc.exitCode ?? 1) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads the Claude Code plugin manifest and returns specs whose recorded
 * installPath no longer exists on disk. This happens when a PVC is reused
 * across containers running as different users (e.g. root → uid 1000): the
 * old installPath points to the previous HOME's `.claude/` directory, which
 * doesn't exist in the new container. Claude Code's `plugin install` is
 * idempotent — it exits 0 when a spec is already recorded even if the path is
 * unreachable — so hooks fire against a missing binary and silently fail.
 */
export function findStalePluginSpecs(
  specs: readonly string[],
  manifestPath: string,
): string[] {
  if (!existsSync(manifestPath)) return [];
  let manifest: { plugins?: Record<string, Array<{ installPath?: string }>> };
  try {
    manifest = JSON.parse(
      readFileSync(manifestPath, "utf8"),
    ) as typeof manifest;
  } catch {
    return [];
  }
  return specs.filter((spec) => {
    const entries = manifest.plugins?.[spec];
    return (
      entries?.length &&
      entries.every((e) => !e.installPath || !existsSync(e.installPath))
    );
  });
}

/** A remote marketplace row from the agent config bundle. */
export interface RemoteMarketplace {
  name: string;
  source: string;
  ref?: string | null;
}

/** Name of the built-in marketplace: its manifest name, else `shipwright`. */
function builtinMarketplaceName(repoRoot: string): string {
  try {
    const manifest = JSON.parse(
      readFileSync(
        join(repoRoot, ".claude-plugin", "marketplace.json"),
        "utf8",
      ),
    );
    if (typeof manifest?.name === "string") return manifest.name;
  } catch {}
  return "shipwright";
}

interface RegisteredMarketplace {
  source?: { repo?: unknown; url?: unknown; path?: unknown; ref?: unknown };
  installLocation?: unknown;
}

/**
 * Reads the Claude CLI's known-marketplaces registry
 * (`known_marketplaces.json`, a sibling of `installed_plugins.json`).
 * Defensive: returns an empty registry for a missing or unparsable file, and
 * warns when the file exists but cannot be read.
 */
function readMarketplaceRegistry(
  registryPath: string,
): Record<string, RegisteredMarketplace | null> {
  if (!existsSync(registryPath)) return {};
  try {
    const registry = JSON.parse(readFileSync(registryPath, "utf8"));
    return registry && typeof registry === "object" ? registry : {};
  } catch (err) {
    console.warn(
      `[agent] could not read ${registryPath} (nothing to heal): ${(err as Error).message}`,
    );
    return {};
  }
}

/** The install location the registry records for `name`, if any. */
function readRegisteredMarketplaceLocation(
  registryPath: string,
  name: string,
): string | undefined {
  const location = readMarketplaceRegistry(registryPath)[name]?.installLocation;
  return typeof location === "string" ? location : undefined;
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** The version the marketplace advertises for `plugin`, if determinable. */
function readMarketplacePluginVersion(
  registryPath: string,
  plugin: string,
  marketplace: string,
): string | undefined {
  const location = readRegisteredMarketplaceLocation(registryPath, marketplace);
  if (location === undefined) return undefined;
  const manifest = readJsonFile(
    join(location, ".claude-plugin", "marketplace.json"),
  ) as
    | {
        plugins?: Array<{ name?: string; version?: unknown; source?: unknown }>;
      }
    | undefined;
  const entry = manifest?.plugins?.find((p) => p?.name === plugin);
  if (!entry) return undefined;
  if (typeof entry.version === "string") return entry.version;
  if (typeof entry.source === "string" && entry.source.startsWith(".")) {
    const own = readJsonFile(
      join(location, entry.source, ".claude-plugin", "plugin.json"),
    ) as { version?: unknown } | undefined;
    if (typeof own?.version === "string") return own.version;
  }
  return undefined;
}

/**
 * After `claude plugin update`, confirm the installed version caught up with
 * the marketplace. A failed marketplace refresh passes silently
 * (anthropics/claude-code#94516), so warn on drift. Never throws.
 */
function warnIfPluginBehindMarketplace(
  spec: string,
  pluginManifestPath: string,
  registryPath: string,
): void {
  try {
    const at = spec.lastIndexOf("@");
    if (at <= 0) return;
    const marketplaceVersion = readMarketplacePluginVersion(
      registryPath,
      spec.slice(0, at),
      spec.slice(at + 1),
    );
    if (marketplaceVersion === undefined) return;
    const installed = (
      readJsonFile(pluginManifestPath) as
        | { plugins?: Record<string, Array<{ version?: unknown }>> }
        | undefined
    )?.plugins?.[spec];
    const version = Array.isArray(installed)
      ? installed[0]?.version
      : undefined;
    if (typeof version !== "string") {
      console.warn(
        `[agent] plugin ${spec} has no installed entry after update (marketplace version ${marketplaceVersion})`,
      );
    } else if (version !== marketplaceVersion) {
      console.warn(
        `[agent] plugin ${spec} installed version ${version} differs from marketplace version ${marketplaceVersion} after update`,
      );
    }
  } catch (err) {
    console.warn(
      `[agent] could not verify ${spec} version (non-fatal): ${(err as Error).message}`,
    );
  }
}

/** Normalises a marketplace source (`owner/repo` or git URL) for comparison. */
function normalizeMarketplaceSource(source: string): string {
  return source
    .trim()
    .replace(/^https:\/\/github\.com\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

/** Whether a registry entry was added from the same source and ref as `row`. */
function registeredMatchesRow(
  entry: RegisteredMarketplace | null | undefined,
  row: RemoteMarketplace,
): boolean {
  const src = entry?.source;
  const registeredSource = [src?.repo, src?.url, src?.path].find(
    (v): v is string => typeof v === "string",
  );
  if (registeredSource === undefined) return false;
  const registeredRef = typeof src?.ref === "string" ? src.ref : null;
  return (
    normalizeMarketplaceSource(registeredSource) ===
      normalizeMarketplaceSource(row.source) &&
    registeredRef === (row.ref ?? null)
  );
}

/**
 * Runs `claude plugin marketplace <args>`; a non-zero exit warns, never throws.
 * `opts.env` overrides the spawn env; `opts.failureHint` is appended to the
 * warning, so a failed command still logs exactly one line.
 */
async function runMarketplaceCommand(
  execFn: ExecFn,
  cwd: string,
  args: string[],
  opts: { env?: Record<string, string | undefined>; failureHint?: string } = {},
): Promise<boolean> {
  const result = await execFn("claude", ["plugin", "marketplace", ...args], {
    cwd,
    env: opts.env ?? pluginEnv(),
  });
  if (result.exitCode !== 0) {
    const hint = opts.failureHint ? ` — ${opts.failureHint}` : "";
    console.warn(
      `[agent] claude plugin marketplace ${args.join(" ")} exited ${result.exitCode}: ${result.stdout}${hint}`,
    );
  }
  return result.exitCode === 0;
}

/**
 * Reconciles one remote marketplace row (from the agent config bundle) to its
 * desired state, then updates it:
 *   1. a baked/built-in marketplace of the same name wins (warn, skip)
 *   2. registered with another source/ref, or with an installLocation that has
 *      no marketplace.json -> remove first
 *   3. not registered -> add `<source>[#ref]`
 *   4. update
 * Only the row's own name is ever touched. Failures warn and continue.
 */
async function reconcileRemoteMarketplace(
  row: RemoteMarketplace,
  managedLocalNames: Set<string>,
  registryPath: string,
  execFn: ExecFn,
  cwd: string,
): Promise<void> {
  if (managedLocalNames.has(row.name)) {
    console.warn(
      `[agent] remote marketplace ${row.name} ignored: a baked marketplace with the same name takes precedence`,
    );
    return;
  }

  const entry = readMarketplaceRegistry(registryPath)[row.name];
  let registered = entry !== undefined && entry !== null;
  if (registered) {
    const location =
      typeof entry?.installLocation === "string"
        ? entry.installLocation
        : undefined;
    const dangling =
      location === undefined ||
      !existsSync(join(location, ".claude-plugin", "marketplace.json"));
    if (dangling || !registeredMatchesRow(entry, row)) {
      console.log(
        `[agent] marketplace ${row.name} is registered with a different source/ref or no marketplace.json — removing before re-adding ${row.source}`,
      );
      await runMarketplaceCommand(execFn, cwd, ["remove", row.name]);
      registered = false;
    }
  }

  // The failure hint names the owner of a GitHub source.
  const slug = githubRepoSlugOfSource(row.source);
  const owner = githubOwnerOfSource(row.source);
  const gh =
    owner !== null
      ? {
          failureHint: `remote marketplace ${row.name} (${slug}) could not be cloned or updated: install the GitHub App on ${owner} or add a repo from ${owner} to the agent's repo scope; under PAT auth, check the token can read ${slug}`,
        }
      : {};

  if (!registered) {
    const spec = row.ref ? `${row.source}#${row.ref}` : row.source;
    await runMarketplaceCommand(execFn, cwd, ["add", spec], gh);
  }
  await runMarketplaceCommand(execFn, cwd, ["update", row.name], gh);

  // The CLI registers a marketplace under its manifest name, so a mismatch
  // leaves the registry without an entry for the row's name.
  const after = readMarketplaceRegistry(registryPath);
  if (after[row.name] === undefined) {
    const actual = Object.entries(after).find(([, e]) =>
      registeredMatchesRow(e, row),
    )?.[0];
    if (actual !== undefined) {
      console.warn(
        `[agent] remote marketplace row ${row.name} cloned a manifest named ${actual} — plugin specs must use @${actual}`,
      );
    }
  }
}

/** Ledger of what installPlugins installed from the config bundle. */
interface PluginLedger {
  plugins: string[];
  marketplaces: string[];
}

const PLUGIN_LEDGER_FILENAME = "agent_plugin_ledger.json";

/** Reads the ledger; a missing or unparsable file is an empty ledger. */
function readPluginLedger(ledgerPath: string): PluginLedger {
  const empty: PluginLedger = { plugins: [], marketplaces: [] };
  if (!existsSync(ledgerPath)) return empty;
  try {
    const raw = JSON.parse(readFileSync(ledgerPath, "utf8"));
    const strings = (v: unknown): string[] =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === "string")
        : [];
    return {
      plugins: strings(raw?.plugins),
      marketplaces: strings(raw?.marketplaces),
    };
  } catch (err) {
    console.warn(
      `[agent] could not read ${ledgerPath} (treating as empty): ${(err as Error).message}`,
    );
    return empty;
  }
}

/** Writes the ledger; failure warns, never throws. */
function writePluginLedger(ledgerPath: string, ledger: PluginLedger): void {
  try {
    writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
  } catch (err) {
    console.warn(
      `[agent] could not write ${ledgerPath}: ${(err as Error).message}`,
    );
  }
}

/**
 * Installs the plugins in the agent's own AgentPlugin rows (seeded from the
 * specialty manifest at create time). No plugin is installed by default. All commands are idempotent (exit 0 when already
 * present / already at latest), so reboots are a silent no-op.
 *
 * Non-fatal — a missing `claude` binary or network blip logs and returns
 * without throwing, so startup is never blocked.
 *
 * The built-in marketplace is only registered when `shipwrightRepoRoot` has a
 * `.claude-plugin/marketplace.json` (the platform image ships none).
 *
 * Marketplace registration order:
 *   1. Extra baked marketplaces (discovered from `extraMarketplacesRoot` or
 *      passed directly via `extraMarketplaceDirs`)
 *   2. Built-in shipwright marketplace (`shipwrightRepoRoot`)
 *
 * Reconciliation (PUI-1.1): the specs and remote marketplaces installed from
 * the config bundle are recorded in a ledger next to `installed_plugins.json`.
 * When `agentPlugins` (or `remoteMarketplaces`) is passed, ledger entries
 * absent from it — a removed row, or a plugin with enabled=false, which the
 * bundle omits — are uninstalled (marketplaces: removed). Only ledger entries
 * are ever removed, so baked, built-in and hand-installed items are untouched;
 * a failed removal stays in the ledger and retries next call. Omit the argument
 * (the boot default call) to skip that half of reconciliation.
 *
 * @param extraMarketplaceDirs - Explicit list of extra marketplace dirs to
 *   register. When provided, `extraMarketplacesRoot` is ignored. Useful for
 *   tests that inject dirs directly without touching the filesystem.
 * @param extraMarketplacesRoot - Convention root scanned by
 *   `discoverBakedMarketplaces`. Defaults to `BAKED_MARKETPLACES_ROOT`
 *   (/opt/shipwright/marketplaces). No-op when the path does not exist.
 */
export async function installPlugins(
  execFn: ExecFn = defaultExec,
  cwd: string = process.cwd(),
  agentPlugins?: AgentPlugin[],
  shipwrightRepoRootOverride?: string,
  pluginManifestPath: string = join(
    process.env.HOME ?? "/root",
    ".claude",
    "plugins",
    "installed_plugins.json",
  ),
  extraMarketplaceDirs?: string[],
  extraMarketplacesRoot: string = BAKED_MARKETPLACES_ROOT,
  env: Record<string, string | undefined> = process.env,
  remoteMarketplaces?: RemoteMarketplace[],
): Promise<void> {
  const shipwrightRepoRoot =
    shipwrightRepoRootOverride ?? resolveShipwrightRepoRoot(env);
  try {
    // Determine which extra marketplace dirs to register.
    // Explicit list (injected via tests) takes precedence over discovery.
    const extraDirs =
      extraMarketplaceDirs !== undefined
        ? extraMarketplaceDirs
        : discoverBakedMarketplaces(extraMarketplacesRoot);

    // Register extra baked marketplaces BEFORE the built-in shipwright marketplace.
    // Idempotent — safe to call on every startup.
    const registryPath = join(
      dirname(pluginManifestPath),
      "known_marketplaces.json",
    );
    for (const dir of extraDirs) {
      // Heal a stale registration: a persistent ~/.claude may still map this
      // marketplace name to a directory that no longer holds a marketplace
      // (e.g. `shipwright` -> /app on the specialist image). Remove it so the
      // add below registers the baked path.
      const name = basename(dir);
      const registered = readRegisteredMarketplaceLocation(registryPath, name);
      if (
        registered !== undefined &&
        !existsSync(join(registered, ".claude-plugin", "marketplace.json"))
      ) {
        console.log(
          `[agent] marketplace ${name} is registered at ${registered} with no marketplace.json — removing before re-adding ${dir}`,
        );
        await runMarketplaceCommand(execFn, cwd, ["remove", name]);
      }
      const extraAdd = await execFn(
        "claude",
        ["plugin", "marketplace", "add", dir],
        { cwd, env: pluginEnv() },
      );
      if (extraAdd.exitCode !== 0) {
        console.warn(
          `[agent] claude plugin marketplace add ${dir} exited ${extraAdd.exitCode}: ${extraAdd.stdout}`,
        );
      }
    }

    // Register the local (built-in) shipwright marketplace so `claude plugin install`
    // can resolve plugins by name. Idempotent — safe to call on every startup.
    const hasRepoMarketplace = existsSync(
      join(shipwrightRepoRoot, ".claude-plugin", "marketplace.json"),
    );
    if (
      !hasRepoMarketplace &&
      extraDirs.some((dir) => basename(dir) === "shipwright")
    ) {
      console.log(
        `[agent] ${shipwrightRepoRoot} has no marketplace.json — using baked shipwright marketplace`,
      );
    }
    if (hasRepoMarketplace) {
      const add = await execFn(
        "claude",
        ["plugin", "marketplace", "add", shipwrightRepoRoot],
        { cwd, env: pluginEnv() },
      );
      if (add.exitCode !== 0) {
        console.warn(
          `[agent] claude plugin marketplace add exited ${add.exitCode}: ${add.stdout}`,
        );
      }
    }

    // Reconcile remote marketplaces (config bundle rows) after every local one
    // is registered, before any plugin install.
    const managedLocalNames = new Set(extraDirs.map((dir) => basename(dir)));
    if (hasRepoMarketplace)
      managedLocalNames.add(builtinMarketplaceName(shipwrightRepoRoot));

    const ledgerPath = join(
      dirname(pluginManifestPath),
      PLUGIN_LEDGER_FILENAME,
    );
    const ledger = readPluginLedger(ledgerPath);
    const nextLedger: PluginLedger = {
      plugins: [...ledger.plugins],
      marketplaces: [...ledger.marketplaces],
    };
    const allSpecs = (agentPlugins ?? []).map(
      (p) => `${p.plugin}@${p.marketplace}`,
    );

    // Uninstall ledger plugins whose row was removed or disabled.
    if (agentPlugins !== undefined) {
      for (const spec of ledger.plugins) {
        if (allSpecs.includes(spec)) continue;
        const result = await execFn("claude", ["plugin", "uninstall", spec], {
          cwd,
          env: pluginEnv(),
        });
        if (result.exitCode === 0) {
          nextLedger.plugins = nextLedger.plugins.filter((x) => x !== spec);
        } else {
          console.warn(
            `[agent] claude plugin uninstall ${spec} (row removed/disabled) exited ${result.exitCode}: ${result.stdout} — retrying next sync`,
          );
        }
      }
    }

    // Remove ledger marketplaces whose row was removed (after their plugins).
    if (remoteMarketplaces !== undefined) {
      const rowNames = new Set(remoteMarketplaces.map((r) => r.name));
      for (const name of ledger.marketplaces) {
        if (rowNames.has(name) || managedLocalNames.has(name)) continue;
        if (await runMarketplaceCommand(execFn, cwd, ["remove", name])) {
          nextLedger.marketplaces = nextLedger.marketplaces.filter(
            (x) => x !== name,
          );
        }
      }
    }

    for (const row of remoteMarketplaces ?? []) {
      await reconcileRemoteMarketplace(
        row,
        managedLocalNames,
        registryPath,
        execFn,
        cwd,
      );
      if (
        !managedLocalNames.has(row.name) &&
        !nextLedger.marketplaces.includes(row.name)
      ) {
        nextLedger.marketplaces.push(row.name);
      }
    }

    // Uninstall any plugin whose recorded installPath no longer exists. This
    // clears stale manifest entries left over from a different-HOME container
    // so the subsequent `install` records the correct path for the current user.
    const staleSpecs = findStalePluginSpecs(allSpecs, pluginManifestPath);
    const failedUninstalls = new Set<string>();
    for (const spec of staleSpecs) {
      console.log(
        `[agent] stale plugin path for ${spec} — uninstalling to force reinstall`,
      );
      const uninstall = await execFn("claude", ["plugin", "uninstall", spec], {
        cwd,
        env: pluginEnv(),
      });
      if (uninstall.exitCode !== 0) {
        console.warn(
          `[agent] claude plugin uninstall ${spec} exited ${uninstall.exitCode}: ${uninstall.stdout}`,
        );
        failedUninstalls.add(spec);
      }
    }

    // Install all plugins .
    // Skip any stale spec whose uninstall failed — install is idempotent and
    // would silently succeed without fixing the stale path, hiding the breakage.
    for (const spec of allSpecs) {
      if (failedUninstalls.has(spec)) continue;
      const install = await execFn("claude", ["plugin", "install", spec], {
        cwd,
        env: pluginEnv(),
      });
      if (install.exitCode !== 0) {
        console.warn(
          `[agent] claude plugin install ${spec} exited ${install.exitCode}: ${install.stdout}`,
        );
      } else if (!nextLedger.plugins.includes(spec)) {
        nextLedger.plugins.push(spec);
      }
    }

    // Update all plugins .
    // Skip specs whose uninstall failed for the same reason as the install loop.
    for (const spec of allSpecs) {
      if (failedUninstalls.has(spec)) continue;
      const update = await execFn("claude", ["plugin", "update", spec], {
        cwd,
        env: pluginEnv(),
      });
      if (update.exitCode !== 0) {
        console.warn(
          `[agent] claude plugin update ${spec} exited ${update.exitCode}: ${update.stdout}`,
        );
      } else {
        warnIfPluginBehindMarketplace(spec, pluginManifestPath, registryPath);
      }
    }

    if (
      nextLedger.plugins.join("\n") !== ledger.plugins.join("\n") ||
      nextLedger.marketplaces.join("\n") !== ledger.marketplaces.join("\n")
    ) {
      writePluginLedger(ledgerPath, nextLedger);
    }
  } catch (err) {
    console.warn(
      `[agent] plugin install failed (non-fatal): ${(err as Error).message}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Initializes $AGENT_HOME with the required directory structure, identity
 * files, and workspace scaffolding.
 *
 * Safe to call on every startup:
 * - Identity/skill files are seeded once with wx semantics (user edits preserved)
 *
 * Throws if required directories cannot be created.
 */
/** Filesystem ops used by ensureDotClaudeSymlink — injectable for tests. */
interface DotClaudeFs {
  mkdirSync: typeof mkdirSync;
  lstatSync: typeof lstatSync;
  unlinkSync: typeof unlinkSync;
  rmSync: typeof rmSync;
  symlinkSync: typeof symlinkSync;
}

const DEFAULT_DOT_CLAUDE_FS: DotClaudeFs = {
  mkdirSync,
  lstatSync,
  unlinkSync,
  rmSync,
  symlinkSync,
};

/**
 * Symlink `linkPath` (~/.claude) → `target` ($AGENT_HOME/dot-claude), ensuring
 * the TARGET directory exists first. ALSO symlinks the sibling `~/.claude.json`
 * → `$AGENT_HOME/claude.json` (see below).
 *
 * The target MUST be created before symlinking: on a fresh PVC the target does
 * not exist, so without this the symlink dangles and every write under
 * ~/.claude — Claude Code's `session-env`, plugin installs — fails (the Bash
 * tool can't initialize, plugin installs exit 1).
 *
 * Existence is probed with `lstatSync`, not `existsSync`: `existsSync` follows
 * the link and returns false for a DANGLING symlink, which would then make
 * `symlinkSync` throw EEXIST on a re-run. `lstatSync` sees the link itself, so
 * a stale/dangling symlink is detected and replaced. A real directory at
 * `linkPath` is removed (logged) before relinking.
 *
 * `~/.claude.json` holds Claude Code's MCP server registrations (`claude mcp
 * add`) and lives OUTSIDE `~/.claude/`, so it needs its own symlink to survive
 * pod restarts. Without it, registered MCP servers (e.g. Linear) silently
 * disappear — Claude reads the ephemeral image copy instead of the PVC's. The
 * target is `$AGENT_HOME/claude.json` (sibling of the dot-claude dir), so
 * existing MCP config from prior deployments is picked up. Unlike the dir, the
 * target is NOT pre-created: it is a FILE that Claude writes on first use, so a
 * dangling symlink is correct until then.
 */
export function ensureDotClaudeSymlink(
  target: string,
  linkPath: string,
  fs: DotClaudeFs = DEFAULT_DOT_CLAUDE_FS,
  log: (msg: string) => void = console.log,
): void {
  // Create the symlink target first so the link never dangles.
  fs.mkdirSync(target, { recursive: true });

  let existing: ReturnType<typeof lstatSync> | null = null;
  try {
    existing = fs.lstatSync(linkPath);
  } catch {
    existing = null; // linkPath does not exist yet — nothing to remove
  }

  if (existing) {
    if (existing.isSymbolicLink()) {
      fs.unlinkSync(linkPath);
    } else {
      log(
        "[entrypoint] ~/.claude is a real directory — removing before symlinking",
      );
      fs.rmSync(linkPath, { recursive: true });
    }
  }

  fs.symlinkSync(target, linkPath);
  log(`[entrypoint] symlinked ${linkPath} → ${target}`);

  // ── ~/.claude.json (MCP server registrations) — file symlink, no mkdir ──────
  const jsonTarget = join(target, "..", "claude.json");
  const jsonLink = `${linkPath}.json`;
  let existingJson: ReturnType<typeof lstatSync> | null = null;
  try {
    existingJson = fs.lstatSync(jsonLink);
  } catch {
    existingJson = null;
  }
  if (existingJson) {
    if (existingJson.isSymbolicLink()) {
      fs.unlinkSync(jsonLink);
    } else {
      // The image ships a real ~/.claude.json — remove it before symlinking so
      // the PVC copy (with MCP registrations) is the one Claude reads.
      fs.rmSync(jsonLink, { recursive: false });
    }
  }
  fs.symlinkSync(jsonTarget, jsonLink);
  log(`[entrypoint] symlinked ${jsonLink} → ${jsonTarget}`);
}

/**
 * Symlink `linkPath` (~/.codex) → `target` ($AGENT_HOME/dot-codex) so Codex
 * state (auth, sessions, config) survives restarts on the persistent volume.
 * Same rules as the ~/.claude link: the target is created first so the link
 * never dangles, and a stale link or real directory at `linkPath` is replaced.
 */
export function ensureDotCodexSymlink(
  target: string,
  linkPath: string,
  fs: DotClaudeFs = DEFAULT_DOT_CLAUDE_FS,
  log: (msg: string) => void = console.log,
): void {
  fs.mkdirSync(target, { recursive: true });
  let existing: ReturnType<typeof lstatSync> | null = null;
  try {
    existing = fs.lstatSync(linkPath);
  } catch {
    existing = null;
  }
  if (existing) {
    if (existing.isSymbolicLink()) {
      fs.unlinkSync(linkPath);
    } else {
      log(
        "[entrypoint] ~/.codex is a real directory — removing before symlinking",
      );
      fs.rmSync(linkPath, { recursive: true });
    }
  }
  fs.symlinkSync(target, linkPath);
  log(`[entrypoint] symlinked ${linkPath} → ${target}`);
}

/**
 * Strips the `@BOOTSTRAP.md` include line from workspace/CLAUDE.md so it
 * doesn't dangle once the First-Run Ritual deletes BOOTSTRAP.md itself.
 * No-op if the path or the include line doesn't exist.
 */
function stripBootstrapInclude(claudeMdPath: string): void {
  if (!existsSync(claudeMdPath)) return;
  const content = readFileSync(claudeMdPath, "utf8");
  const lines = content.split("\n");
  const filtered = lines.filter((line) => !line.includes("@BOOTSTRAP.md"));
  if (filtered.length === lines.length) return; // nothing to strip
  writeFileSync(claudeMdPath, filtered.join("\n"), "utf8");
}

/** Writes `content` to `path` only when it differs from what is on disk. */
function writeIfChanged(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, "utf8") === content) return;
  writeFileSync(path, content, "utf8");
}

export function ensureAgentHome(
  home: string,
  // ARD-6.1: the entrypoint exports the agent's type (from the config
  // response) as SHIPWRIGHT_AGENT_TYPE before spawning this process.
  specialty: string | undefined = process.env.SHIPWRIGHT_AGENT_TYPE,
  templatesDir: string = resolveTemplatesDir(specialty),
): void {
  const workspaceDir = join(home, "workspace");
  const stateDir = join(workspaceDir, "state");
  const reposDir = join(workspaceDir, "repos");
  const worktreesDir = join(workspaceDir, "worktrees");

  const claudeDir = join(workspaceDir, ".claude");
  const skillsDir = join(claudeDir, "skills");
  const commandsDir = join(claudeDir, "commands");

  const miseDir = join(home, "mise");

  // Create required directories (throws on permission error)
  for (const dir of [
    workspaceDir,
    claudeDir,
    skillsDir,
    commandsDir,
    stateDir,
    reposDir,
    worktreesDir,
    miseDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  // Check new workspace status BEFORE seeding identity files (markers include SOUL.md)
  const newWorkspace = isNewWorkspace(home);

  // Seed identity files into workspace/ (Claude's cwd — where CLAUDE.md is auto-loaded)
  seedFile(
    join(workspaceDir, "CLAUDE.md"),
    readTemplate("CLAUDE.md.template", templatesDir),
  );

  // Layered files (ARD-6.2), rewritten on boot unlike the seeded-once files:
  // RUNTIME.md is runtime-owned and identical for every agent; SPECIALTY.md
  // comes from the specialty's template dir (empty when it provides none, so
  // the CLAUDE.md include never dangles). Unused until a CLAUDE.md includes them.
  writeIfChanged(
    join(workspaceDir, "RUNTIME.md"),
    readTemplate("RUNTIME.md.template"),
  );
  writeIfChanged(
    join(workspaceDir, "SPECIALTY.md"),
    existsSync(join(templatesDir, "SPECIALTY.md.template"))
      ? readTemplate("SPECIALTY.md.template", templatesDir)
      : "",
  );

  // Seed VOICE.md once (wx semantics — user edits preserved)
  seedFile(
    join(workspaceDir, "VOICE.md"),
    readOptionalTemplate("VOICE.md.template", templatesDir),
  );

  seedFile(
    join(workspaceDir, "SOUL.md"),
    readTemplate("SOUL.md.template", templatesDir),
  );
  seedFile(
    join(workspaceDir, "IDENTITY.md"),
    readTemplate("IDENTITY.md.template", templatesDir),
  );

  // workspace/mise.toml is deliberately NOT seeded: tools come from the agent
  // image, and mise is for repos that pin versions and one-off tools. An
  // existing mise.toml on the volume is never touched.

  // Seed workspace/requirements.txt — Python package dependencies; seeded once (wx)
  seedFile(
    join(workspaceDir, "requirements.txt"),
    readOptionalTemplate("requirements.txt.template", templatesDir),
  );

  // Create state/reviews/ directory for review artifacts (PR_REVIEW files)
  mkdirSync(join(stateDir, "reviews"), { recursive: true });

  // Bootstrap seeding for new workspaces
  const state = loadState(home);

  if (newWorkspace && !state.bootstrapSeededAt) {
    seedFile(
      join(workspaceDir, "BOOTSTRAP.md"),
      readOptionalTemplate("BOOTSTRAP.md.template", templatesDir),
    );
    state.bootstrapSeededAt = new Date().toISOString();
    saveState(home, state);
  } else if (
    state.bootstrapSeededAt &&
    !existsSync(join(workspaceDir, "BOOTSTRAP.md")) &&
    !state.setupCompletedAt
  ) {
    // First startup after the ritual deletes BOOTSTRAP.md — clean up the
    // now-dangling include before setupCompletedAt gates this branch off.
    stripBootstrapInclude(join(workspaceDir, "CLAUDE.md"));
    state.setupCompletedAt = new Date().toISOString();
    saveState(home, state);
  }
}

// ---------------------------------------------------------------------------
// Mise startup
// ---------------------------------------------------------------------------

/**
 * Wires mise into the agent's shells. It never installs anything:
 * - Puts `$MISE_DATA_DIR/shims` (default `<home>/mise/shims`) on process.env.PATH
 * - Activates mise in bash (`~/.bashrc`)
 * - When workspace/mise.toml exists, logs the tools it declares that are not
 *   installed yet, so a missing tool is never silent. They install on first
 *   use (`mise exec`, or the not-found handler of the activated shell; see
 *   runToolCacheStartup) or with `mise install`.
 *
 * Cache and data directories are set by runToolCacheStartup, which runs before
 * this and does not depend on mise.
 *
 * Non-fatal: mise failures are logged but do not abort startup.
 */
export async function runMiseStartup(
  home: string,
  execFn: ExecFn = defaultExec,
): Promise<void> {
  const workspaceDir = join(home, "workspace");

  // Shims first: an account image may set its own MISE_DATA_DIR.
  const shimsDir = join(
    process.env.MISE_DATA_DIR || join(home, "mise"),
    "shims",
  );
  const pathParts = (process.env.PATH ?? "").split(":").filter(Boolean);
  if (!pathParts.includes(shimsDir)) {
    process.env.PATH = [shimsDir, ...pathParts].join(":");
  }

  // Activate mise in any bash session the agent spawns (e.g. Claude Code's Bash
  // tool). The shims-on-PATH prepend only reaches direct subprocesses;
  // login/interactive shells re-source profile files that reset PATH.
  // Idempotent so repeated boots don't stack duplicate lines.
  const bashrc = join(process.env.HOME ?? home, ".bashrc");
  if (
    !existsSync(bashrc) ||
    !readFileSync(bashrc, "utf8").includes("mise activate bash")
  ) {
    appendFileSync(bashrc, '\neval "$(mise activate bash)"\n');
    console.log(`[agent] mise activation appended to ${bashrc}`);
  }

  if (!existsSync(join(workspaceDir, "mise.toml"))) return;

  // Report only; never install at startup.
  try {
    const missing = await execFn("mise", ["ls", "--missing"], {
      cwd: workspaceDir,
    });
    const list = missing.stdout.trim();
    if (missing.exitCode === 0 && list) {
      console.log(
        `[agent] mise tools declared but not installed (installed on first use, or run \`mise install\`): ${list.split("\n").join("; ")}`,
      );
    }
  } catch (err) {
    console.warn(
      `[agent] could not check declared mise tools: ${(err as Error).message}`,
    );
  }
}
