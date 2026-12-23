/**
 * Runtime-neutral plugin reconcile. Drives a PluginManager through the ledger
 * diff and the uninstall/remove/add/install/update ordering. Everything that
 * is specific to one runtime's CLI or state files lives behind the manager.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { githubOwnerOfSource, githubRepoSlugOfSource } from "../gh-helpers.ts";
import { recordPluginSync } from "./sync-status.ts";
import type {
  InstalledPluginsState,
  PluginCommandResult,
  PluginManager,
  RegisteredMarketplace,
} from "./types.ts";

/** A remote marketplace row from the agent config bundle. */
export interface RemoteMarketplace {
  name: string;
  source: string;
  ref?: string | null;
}

/** A plugin row from the agent config bundle. */
export interface PluginRow {
  plugin: string;
  marketplace: string;
}

/** Ledger of what the reconcile installed from the config bundle. */
export interface PluginLedger {
  plugins: string[];
  marketplaces: string[];
}

export interface ReconcileOptions {
  manager: PluginManager;
  /** Marketplace directories baked into the image, registered first. */
  extraDirs: string[];
  /** Root of the built-in marketplace; registered when it has a manifest. */
  builtinRoot: string;
  /** Plugin rows; when given, ledger plugins absent from it are uninstalled. */
  agentPlugins?: PluginRow[];
  /** Remote marketplace rows; when given, ledger marketplaces absent from it are removed. */
  remoteMarketplaces?: RemoteMarketplace[];
}

/**
 * Specs whose every recorded install path no longer exists on disk. A stale
 * entry left over from a different HOME makes an idempotent install exit 0
 * without fixing the path, so those specs are uninstalled first.
 */
export function findStaleSpecs(
  specs: readonly string[],
  state: InstalledPluginsState | undefined,
): string[] {
  if (!state) return [];
  return specs.filter((spec) => {
    const entries = state.plugins?.[spec];
    return (
      entries?.length &&
      entries.every((e) => !e.installPath || !existsSync(e.installPath))
    );
  });
}

/** Name of the built-in marketplace: its manifest name, else `shipwright`. */
function builtinMarketplaceName(
  manager: PluginManager,
  repoRoot: string,
): string {
  try {
    const manifest = JSON.parse(
      readFileSync(manager.marketplaceManifestPath(repoRoot), "utf8"),
    );
    if (typeof manifest?.name === "string") return manifest.name;
  } catch {}
  return "shipwright";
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
 * Warns about a non-zero exit, never throws. `suffix` is appended to the
 * command and `hint` to the line, so a failed command still logs one line.
 */
function warnIfFailed(
  result: PluginCommandResult,
  opts: { includeTarget?: boolean; suffix?: string; hint?: string } = {},
): boolean {
  if (result.exitCode !== 0) {
    const command =
      opts.includeTarget === false
        ? result.verb
        : `${result.verb} ${result.target}`;
    const hint = opts.hint ? ` — ${opts.hint}` : "";
    console.warn(
      `[agent] ${command}${opts.suffix ?? ""} exited ${result.exitCode}: ${result.stdout}${hint}`,
    );
  }
  return result.exitCode === 0;
}

/**
 * After an update, confirm the installed version caught up with the
 * marketplace. A failed marketplace refresh can pass silently, so warn on
 * drift. Never throws.
 */
function warnIfPluginBehindMarketplace(
  manager: PluginManager,
  spec: string,
): void {
  try {
    const at = spec.lastIndexOf("@");
    if (at <= 0) return;
    const marketplaceVersion = manager.readMarketplacePluginVersion(
      spec.slice(0, at),
      spec.slice(at + 1),
    );
    if (marketplaceVersion === undefined) return;
    const installed = manager.readInstalledState()?.plugins?.[spec];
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

/**
 * Reconciles one remote marketplace row (from the agent config bundle) to its
 * desired state, then updates it:
 *   1. a baked/built-in marketplace of the same name wins (warn, skip)
 *   2. registered with another source/ref, or with an installLocation that has
 *      no manifest -> remove first
 *   3. not registered -> add `<source>[#ref]`
 *   4. update
 * Only the row's own name is ever touched. Failures warn and continue.
 */
async function reconcileRemoteMarketplace(
  manager: PluginManager,
  row: RemoteMarketplace,
  managedLocalNames: Set<string>,
): Promise<boolean> {
  let ok = true;
  if (managedLocalNames.has(row.name)) {
    console.warn(
      `[agent] remote marketplace ${row.name} ignored: a baked marketplace with the same name takes precedence`,
    );
    return ok;
  }

  const entry = manager.readMarketplaceRegistry()[row.name];
  let registered = entry !== undefined && entry !== null;
  if (registered) {
    const location =
      typeof entry?.installLocation === "string"
        ? entry.installLocation
        : undefined;
    const dangling =
      location === undefined ||
      !existsSync(manager.marketplaceManifestPath(location));
    if (dangling || !registeredMatchesRow(entry, row)) {
      console.log(
        `[agent] marketplace ${row.name} is registered with a different source/ref or no marketplace.json — removing before re-adding ${row.source}`,
      );
      ok = warnIfFailed(await manager.removeMarketplace(row.name)) && ok;
      registered = false;
    }
  }

  // The failure hint names the owner of a GitHub source.
  const slug = githubRepoSlugOfSource(row.source);
  const owner = githubOwnerOfSource(row.source);
  const gh =
    owner !== null
      ? {
          hint: `remote marketplace ${row.name} (${slug}) could not be cloned or updated: install the GitHub App on ${owner} or add a repo from ${owner} to the agent's repo scope; under PAT auth, check the token can read ${slug}`,
        }
      : {};

  if (!registered) {
    const spec = row.ref ? `${row.source}#${row.ref}` : row.source;
    ok = warnIfFailed(await manager.addMarketplace(spec), gh) && ok;
  }
  ok = warnIfFailed(await manager.updateMarketplace(row.name), gh) && ok;

  // The CLI registers a marketplace under its manifest name, so a mismatch
  // leaves the registry without an entry for the row's name.
  const after = manager.readMarketplaceRegistry();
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
  return ok;
}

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
 * Non-fatal wrapper around the reconcile: any error logs and returns, so
 * startup is never blocked.
 *
 * Marketplace registration order:
 *   1. Extra baked marketplaces (`extraDirs`)
 *   2. Built-in marketplace (`builtinRoot`)
 *   3. Remote marketplace rows
 *
 * Reconciliation: the specs and remote marketplaces installed from the config
 * bundle are recorded in a per-runtime ledger in the manager's state dir. When
 * `agentPlugins` (or `remoteMarketplaces`) is passed, ledger entries absent
 * from it are uninstalled (marketplaces: removed). Only ledger entries are ever
 * removed, so baked, built-in and hand-installed items are untouched; a failed
 * removal stays in the ledger and retries next call.
 */
export async function reconcilePlugins(opts: ReconcileOptions): Promise<void> {
  try {
    const ok = await reconcile(opts);
    recordPluginSync(ok ? "ok" : "failed");
  } catch (err) {
    recordPluginSync("failed");
    console.warn(
      `[agent] plugin install failed (non-fatal): ${(err as Error).message}`,
    );
  }
}

/** Returns true when every command succeeded; failures warn and continue. */
async function reconcile(opts: ReconcileOptions): Promise<boolean> {
  const { manager, extraDirs, builtinRoot, agentPlugins, remoteMarketplaces } =
    opts;
  let allOk = true;
  const track = (
    result: PluginCommandResult,
    o?: Parameters<typeof warnIfFailed>[1],
  ): boolean => {
    const ok = warnIfFailed(result, o);
    if (!ok) allOk = false;
    return ok;
  };

  // Register extra baked marketplaces BEFORE the built-in one.
  // Idempotent — safe to call on every startup.
  for (const dir of extraDirs) {
    // Heal a stale registration: a persistent state dir may still map this
    // marketplace name to a directory that no longer holds a marketplace
    // (e.g. `shipwright` -> /app on the specialist image). Remove it so the
    // add below registers the baked path.
    const name = basename(dir);
    const location = manager.readMarketplaceRegistry()[name]?.installLocation;
    const registered = typeof location === "string" ? location : undefined;
    if (
      registered !== undefined &&
      !existsSync(manager.marketplaceManifestPath(registered))
    ) {
      console.log(
        `[agent] marketplace ${name} is registered at ${registered} with no marketplace.json — removing before re-adding ${dir}`,
      );
      track(await manager.removeMarketplace(name));
    }
    track(await manager.addMarketplace(dir));
  }

  // Register the local (built-in) marketplace so installs can resolve plugins
  // by name. Idempotent — safe to call on every startup.
  const hasRepoMarketplace = existsSync(
    manager.marketplaceManifestPath(builtinRoot),
  );
  if (
    !hasRepoMarketplace &&
    extraDirs.some((dir) => basename(dir) === "shipwright")
  ) {
    console.log(
      `[agent] ${builtinRoot} has no marketplace.json — using baked shipwright marketplace`,
    );
  }
  if (hasRepoMarketplace) {
    track(await manager.addMarketplace(builtinRoot), {
      includeTarget: false,
    });
  }

  // Reconcile remote marketplaces (config bundle rows) after every local one
  // is registered, before any plugin install.
  const managedLocalNames = new Set(extraDirs.map((dir) => basename(dir)));
  if (hasRepoMarketplace)
    managedLocalNames.add(builtinMarketplaceName(manager, builtinRoot));

  const ledgerPath = join(manager.stateDir, manager.ledgerFilename);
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
      const result = await manager.uninstallPlugin(spec);
      if (result.exitCode === 0) {
        nextLedger.plugins = nextLedger.plugins.filter((x) => x !== spec);
      } else {
        allOk = false;
        console.warn(
          `[agent] ${result.verb} ${spec} (row removed/disabled) exited ${result.exitCode}: ${result.stdout} — retrying next sync`,
        );
      }
    }
  }

  // Remove ledger marketplaces whose row was removed (after their plugins).
  if (remoteMarketplaces !== undefined) {
    const rowNames = new Set(remoteMarketplaces.map((r) => r.name));
    for (const name of ledger.marketplaces) {
      if (rowNames.has(name) || managedLocalNames.has(name)) continue;
      if (track(await manager.removeMarketplace(name))) {
        nextLedger.marketplaces = nextLedger.marketplaces.filter(
          (x) => x !== name,
        );
      }
    }
  }

  for (const row of remoteMarketplaces ?? []) {
    if (!(await reconcileRemoteMarketplace(manager, row, managedLocalNames))) {
      allOk = false;
    }
    if (
      !managedLocalNames.has(row.name) &&
      !nextLedger.marketplaces.includes(row.name)
    ) {
      nextLedger.marketplaces.push(row.name);
    }
  }

  // Uninstall any plugin whose recorded installPath no longer exists. This
  // clears stale entries left over from a different-HOME container so the
  // subsequent install records the correct path for the current user.
  const staleSpecs = findStaleSpecs(allSpecs, manager.readInstalledState());
  const failedUninstalls = new Set<string>();
  for (const spec of staleSpecs) {
    console.log(
      `[agent] stale plugin path for ${spec} — uninstalling to force reinstall`,
    );
    if (!track(await manager.uninstallPlugin(spec))) {
      failedUninstalls.add(spec);
    }
  }

  // Install all plugins.
  // Skip any stale spec whose uninstall failed — install is idempotent and
  // would silently succeed without fixing the stale path, hiding the breakage.
  for (const spec of allSpecs) {
    if (failedUninstalls.has(spec)) continue;
    if (
      track(await manager.installPlugin(spec)) &&
      !nextLedger.plugins.includes(spec)
    ) {
      nextLedger.plugins.push(spec);
    }
  }

  // Update all plugins.
  // Skip specs whose uninstall failed for the same reason as the install loop.
  for (const spec of allSpecs) {
    if (failedUninstalls.has(spec)) continue;
    if (track(await manager.updatePlugin(spec))) {
      warnIfPluginBehindMarketplace(manager, spec);
    }
  }

  if (
    nextLedger.plugins.join("\n") !== ledger.plugins.join("\n") ||
    nextLedger.marketplaces.join("\n") !== ledger.marketplaces.join("\n")
  ) {
    writePluginLedger(ledgerPath, nextLedger);
  }
  return allOk;
}
