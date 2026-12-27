/**
 * agent/src/runtime/setup-github-auth.ts
 *
 * Wires GitHub authentication on agent startup.
 *
 * - GitHub App path (an app with an id + private key from the config bundle):
 *   engages only if the app's installation pin is set or installation
 *   discovery finds at least one usable in-scope installation. Mints the
 *   default installation's token (plus one per usable installation, even a
 *   single one) and publishes them to the credential broker's memory (never
 *   to disk), configures the commit author identity, and starts exactly one
 *   background refresh. The single-installation (pinned) path mints with the
 *   same per-owner repo limit; if the owner or limit can't be resolved, nothing
 *   is minted or published and the next tick retries.
 * - Otherwise (a PAT agent, or no credentials): skips; the credential broker
 *   serves a PAT (createPatBrokerPublisher) and the caller retries App auth
 *   on its next tick.
 *
 * Resolves true iff App auth activated. Not safely re-invokable after it
 * resolves true — each activation starts its own refresh interval — so
 * callers gate repeat calls on that result (github-auth-startup.ts).
 */

import type { GitHubAppSource } from "./agent-github-apps-ref.ts";
import type { AppTokenUpdate } from "./credential-broker-app-tokens.ts";
import type { BotIdentity } from "./github-app-auth.ts";
import type { InstallationsSnapshot } from "./github-installations.ts";
import {
  RepoLimitError,
  type RepoLimits,
  repositoryNamesFor,
} from "./github-token-repo-limits.ts";

interface TokenManagerLike {
  getToken(): Promise<string>;
  startBackgroundRefresh(onRefresh: (token: string) => Promise<void>): void;
}

export interface GitHubAuthDepsLogger {
  error: (...args: unknown[]) => void;
}

export interface GitHubAuthDeps {
  env: Record<string, string | undefined>;
  /** The synced GitHub Apps (config bundle), lowest priority first. */
  getApps: () => GitHubAppSource[];
  /**
   * Not called: the pinned path uses createLimitedTokenManager. Kept so the
   * exported shape stays compatible.
   */
  createTokenManager: (source: GitHubAppSource) => TokenManagerLike;
  /**
   * Token manager for one app's pinned installation. It must limit every mint
   * to the names `getRepositoryNames` returns, and not mint when it throws.
   * Required for the pinned path to mint.
   */
  createLimitedTokenManager?: (
    source: GitHubAppSource,
    getRepositoryNames: () => string[],
  ) => TokenManagerLike;
  /** The live repo limit. Required for the pinned path to mint. */
  getRepoLimits?: () => RepoLimits | null;
  /** The pinned installation's owner. Required for the pinned path to mint. */
  getInstallationOwner?: (source: GitHubAppSource) => Promise<string>;
  /** Drops the published default token. */
  clearToken?: () => void;
  /**
   * Called once the pinned path activates and publishes, with a handle for
   * the config-sync tick (it fits githubInstallationsManagerRef). Without
   * it, a changed repo limit applies only at the 30-minute refresh.
   */
  onPinnedActivated?: (handle: PinnedTokenRecheck) => void;
  getBotIdentity: (source: GitHubAppSource) => Promise<BotIdentity>;
  spawnSync: (
    cmd: string,
    args: string[],
    opts: {
      stdio: "inherit" | "pipe" | "ignore";
      env: Record<string, string | undefined>;
    },
  ) => { status: number | null };
  /**
   * Publishes the pinned installation's token (the single-installation path).
   * Absent: that path only configures the author identity and mints nothing.
   */
  publishToken?: (token: string) => void;
  logger?: GitHubAuthDepsLogger;
  /**
   * Installation discovery. When absent, App auth requires the
   * installation pin on the first app that has one and uses the
   * single-installation token manager (the pre-discovery behavior).
   */
  installations?: GitHubInstallationsDeps;
}

/**
 * The pinned path's config-sync hook. `refresh` re-reads the repo limit: a
 * changed limit re-mints and publishes, a refused one clears the published
 * token, and an unchanged one reuses the cached token (no GitHub call).
 * `reconcile` is a no-op: a pinned installation has nothing to discover.
 */
export interface PinnedTokenRecheck {
  reconcile(scopeOwners: string[] | null): Promise<void>;
  refresh(): Promise<void>;
}

/** The slice of GitHubInstallationsManager setupGitHubAuth drives. */
interface InstallationsManagerLike {
  reconcile(scopeOwners: string[] | null): Promise<void>;
  getState(): InstallationsSnapshot;
  getToken(installationId: number): Promise<string>;
  /** Mints every non-broken installation, marking rejected ones broken. */
  refresh?(): Promise<void>;
  start(): void;
}

export interface GitHubInstallationsDeps {
  /**
   * Builds a manager; it must call `onTokensChanged` whenever a token may
   * have changed (mint, or installation set/health change).
   */
  createManager: (onTokensChanged: () => void) => InstallationsManagerLike;
  /** Scoped repo owners, or null while scope is unsynced (pinned-only). */
  getScopeOwners: () => string[] | null;
  publishTokens: (input: AppTokenUpdate) => void;
  /** Called once with the manager App auth activated with. */
  onActivated?: (manager: InstallationsManagerLike) => void;
}

function runOrWarn(
  spawnSync: GitHubAuthDeps["spawnSync"],
  cmd: string,
  args: string[],
  env: Record<string, string | undefined>,
  logger: { error: (...args: unknown[]) => void } = console,
): void {
  const { status } = spawnSync(cmd, args, { stdio: "inherit", env });
  if (status !== 0) {
    logger.error(
      `[entrypoint] ${cmd} ${args.join(" ")} exited with status ${status} — git auth may be broken`,
    );
  }
}

export async function setupGitHubAuth(deps: GitHubAuthDeps): Promise<boolean> {
  const { env, spawnSync, logger } = deps;

  // Repos on the PVC may be owned by root (uid 0) while the agent runs as uid 1000.
  // Set safe.directory unconditionally so git can operate on them regardless of auth path.
  runOrWarn(
    spawnSync,
    "git",
    ["config", "--global", "safe.directory", "*"],
    env,
    logger,
  );

  const apps = deps.getApps();

  if (apps.length > 0) {
    if (deps.installations) {
      const pending = await prepareInstallations(deps, deps.installations);
      if (pending) {
        const identity = await configureAppGit(
          deps,
          apps[0] as GitHubAppSource,
        );
        // Started only after git config succeeded, so a failed setup (retried
        // next tick) never leaves a refresh interval behind.
        pending.start();
        logAppConfigured(identity);
        return true;
      }
    }
    const pinned = apps.find((app) => app.pinnedId !== null);
    if (pinned) {
      try {
        await setupPinnedTokenManager(deps, pinned);
        return true;
      } catch (err) {
        // A suspended or otherwise failing pin must not take boot down: report
        // not-active so the caller retries on its next tick.
        (logger ?? console).error(
          "[entrypoint] pinned GitHub App installation unusable — will retry:",
          err instanceof Error ? err.message : String(err),
        );
        return false;
      }
    }
  }

  console.log(
    "[entrypoint] No usable GitHub App credentials — skipping GitHub App setup",
  );
  return false;
}

/** Sets the App bot as commit author. */
async function configureAppGit(
  deps: GitHubAuthDeps,
  source: GitHubAppSource,
): Promise<AppIdentity> {
  const { env, spawnSync, logger } = deps;
  const { slug, userId } = await deps.getBotIdentity(source);
  const botEmail = `${userId}+${slug}[bot]@users.noreply.github.com`;
  runOrWarn(
    spawnSync,
    "git",
    ["config", "--global", "user.name", `${slug}[bot]`],
    env,
    logger,
  );
  runOrWarn(
    spawnSync,
    "git",
    ["config", "--global", "user.email", botEmail],
    env,
    logger,
  );
  return { slug, userId };
}

type AppIdentity = Pick<BotIdentity, "slug" | "userId">;

function logAppConfigured({ slug, userId }: AppIdentity): void {
  console.log(
    `[entrypoint] GitHub App auth configured as ${slug}[bot] (user ${userId}), background refresh started`,
  );
}

/** Single pinned installation via its own token manager (pre-discovery path). */
async function setupPinnedTokenManager(
  deps: GitHubAuthDeps,
  source: GitHubAppSource,
): Promise<void> {
  console.log(
    "[entrypoint] GitHub App credentials detected — initializing token manager",
  );
  const { logger } = deps;
  const publish = deps.publishToken;
  if (!publish) {
    // This process holds no broker: only the author identity is configured.
    logAppConfigured(await configureAppGit(deps, source));
    return;
  }
  const createManager = deps.createLimitedTokenManager;
  if (!createManager) {
    throw new Error("repo limit unavailable: no limited token manager");
  }
  const repositoryNames = await pinnedRepositoryNames(deps, source);
  // The token this setup currently publishes: null before the first publish
  // (the broker may hold another credential, which a refusal must leave in
  // place) and after a refusal cleared it.
  let current: string | null = null;
  const publishCurrent = (token: string) => {
    if (token === current) return;
    publish(token);
    current = token;
  };
  const manager = createManager(source, () => {
    try {
      return repositoryNames();
    } catch (err) {
      if (current !== null) {
        deps.clearToken?.();
        current = null;
      }
      throw err;
    }
  });
  const token = await manager.getToken();
  const identity = await configureAppGit(deps, source);
  // Published only after every fallible step, so a failed setup leaves nothing.
  publishCurrent(token);
  manager.startBackgroundRefresh(async (refreshedToken) => {
    publishCurrent(refreshedToken);
  });
  // The config-sync tick re-checks the limit, so a narrowed repo list (or a
  // refused one listed again) applies on the next tick, not the next refresh.
  deps.onPinnedActivated?.({
    reconcile: async () => {},
    refresh: async () => {
      try {
        publishCurrent(await manager.getToken());
      } catch (err) {
        if (err instanceof RepoLimitError) {
          console.log(`[github-auth] ${err.message}`);
          return;
        }
        (logger ?? console).error(
          "[github-auth] pinned token re-check failed:",
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  });
  logAppConfigured(identity);
}

/**
 * A live reader of the pinned installation's repo limit. It throws whenever the
 * limit can't be resolved; there is no unlimited fallback.
 */
async function pinnedRepositoryNames(
  deps: GitHubAuthDeps,
  source: GitHubAppSource,
): Promise<() => string[]> {
  if (!deps.getInstallationOwner) {
    throw new Error("repo limit unavailable: no installation owner lookup");
  }
  const owner = await deps.getInstallationOwner(source);
  return () => {
    const limits = deps.getRepoLimits?.();
    if (!limits) throw new Error("repo limit unavailable: no repo list");
    return repositoryNamesFor(limits, owner);
  };
}

/**
 * Discovers installations and, if the pin or at least one in-scope
 * installation is usable, publishes the tokens and returns a `start`
 * handle that begins the manager's single refresh timer and publishes it via
 * `onActivated`. Returns null (nothing published or started) otherwise.
 */
async function prepareInstallations(
  deps: GitHubAuthDeps,
  inst: GitHubInstallationsDeps,
): Promise<{ start: () => void } | null> {
  let active = false;
  let writing: Promise<unknown> = Promise.resolve();
  const manager = inst.createManager(() => {
    if (!active) return;
    writing = writing.then(() => writeInstallationTokens(manager, inst, deps));
  });

  await manager.reconcile(inst.getScopeOwners());
  // Mint through the manager so an installation suspended or rejected at mint
  // time is marked broken and skipped, instead of surfacing as a boot error.
  await manager.refresh?.();
  // Shadowed installations (another app wins their owner) are never minted.
  const installations = manager
    .getState()
    .installations.filter((i) => !i.shadowed);
  if (!installations.some((i) => i.health !== "broken")) return null;

  console.log(
    `[entrypoint] GitHub App credentials detected — ${installations.length} installation(s) selected`,
  );
  if (!(await writeInstallationTokens(manager, inst, deps, true))) return null;

  return {
    start: () => {
      active = true;
      manager.start();
      inst.onActivated?.(manager);
    },
  };
}

/**
 * Publishes the default installation's token and per-owner tokens for every
 * installation that mints. Returns false if no default token could be minted.
 * Never throws unless `throwOnError` — refresh-time failures keep the last
 * good tokens.
 */
async function writeInstallationTokens(
  manager: InstallationsManagerLike,
  inst: GitHubInstallationsDeps,
  deps: GitHubAuthDeps,
  throwOnError = false,
): Promise<boolean> {
  try {
    const { installations, defaultId } = manager.getState();
    const ownerTokens: Record<string, string> = {};
    const tokenById = new Map<number, string>();
    const failedOwners: string[] = [];
    const refusedIds = new Set<number>();
    for (const i of installations) {
      // Shadowed installations (another app wins the owner) are never minted
      // and never kept.
      if (i.shadowed) continue;
      // A broken installation is skipped, but keeps its last good token until
      // a new one replaces it.
      if (i.health === "broken") {
        if (i.owner) failedOwners.push(i.owner);
        continue;
      }
      try {
        const token = await manager.getToken(i.id);
        tokenById.set(i.id, token);
        if (i.owner) ownerTokens[i.owner] = token;
      } catch (err) {
        // A repo-limit refusal is a deliberate "no token" for this owner: it
        // is not a transient failure, so the last good (wider or stale)
        // token must not be kept for it.
        if (err instanceof RepoLimitError) {
          // Expected state, not a fault: info log, other owners unaffected.
          console.log(`[github-auth] ${err.message}`);
          refusedIds.add(i.id);
          continue;
        }
        // a failed mint never blocks the others; refresh keeps its last good token
        if (i.owner) failedOwners.push(i.owner);
      }
    }
    const defaultMinted =
      defaultId !== null ? tokenById.get(defaultId) : undefined;
    // Boot falls back to any minted token; refresh never substitutes another
    // installation's token for the default.
    const defaultToken = throwOnError
      ? (defaultMinted ?? tokenById.values().next().value)
      : defaultMinted;
    if (throwOnError) {
      if (defaultToken === undefined) return false;
      inst.publishTokens({ defaultToken, ownerTokens });
      return true;
    }
    // A refusal still publishes (even with nothing minted) so the refused
    // owner's token, and the default when its owner is refused, is dropped.
    const clearDefault =
      defaultToken === undefined &&
      defaultId !== null &&
      refusedIds.has(defaultId);
    if (
      defaultToken === undefined &&
      tokenById.size === 0 &&
      refusedIds.size === 0
    ) {
      return false;
    }
    for (const owner of failedOwners) {
      console.log(
        `[github-auth] mint failed for ${owner} — keeping last good token`,
      );
    }
    inst.publishTokens({
      defaultToken,
      ownerTokens,
      failedOwners,
      ...(clearDefault ? { clearDefault: true } : {}),
    });
    return true;
  } catch (err) {
    if (throwOnError) throw err;
    (deps.logger ?? console).error(
      "[github-auth] token publish failed:",
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}
