/**
 * agent/src/runtime/github-auth-deps.ts
 *
 * Builds the production GitHubAuthDeps for setupGitHubAuth() — shared by
 * entrypoint-main.ts (one-shot boot call, Step 5) and index.ts
 * (retry-on-tick via github-auth-startup.ts's startGitHubAuthIfPossible())
 * so the two separate processes wire identical spawnSync behavior instead of
 * duplicating it.
 *
 * Only index.ts enables installation discovery (`withInstallations`) and
 * holds the credential broker: it owns repo scope (agentReposRef) and
 * publishes every token to the broker's memory (`appTokenSink`). The
 * entrypoint process has no broker, so it only configures git (identity).
 */

import { secretsEqual } from "@app-vitals/agent-lib/secrets-equal";
import { createAppAuth } from "@octokit/auth-app";
import {
  type AgentGitHubAppsRef,
  agentGitHubAppsRef,
  type GitHubAppSource,
  resolveGitHubAppSources,
} from "./agent-github-apps-ref.ts";
import { agentMarketplaceSourcesRef } from "./agent-marketplace-sources-ref.ts";
import { agentReposRef } from "./agent-repos-ref.ts";
import type { AppTokenUpdate } from "./credential-broker-app-tokens.ts";
import {
  createGitHubTokenManager,
  fetchInstallationOwner,
  type GitHubTokenManager,
  getBotIdentity,
} from "./github-app-auth.ts";
import {
  githubInstallationsManagerRef,
  scopeOwnersOf,
} from "./github-auth-startup.ts";
import type { GitHubRouteState } from "./github-pat.ts";
import {
  GitHubInstallationsManager,
  type ManagedGitHubApp,
} from "./github-installations.ts";
import {
  type GitHubInstallationsReporter,
  NoopGitHubInstallationsReporter,
  startInstallationsHeartbeat,
} from "./github-installations-reporter.ts";
import {
  buildRepoLimits,
  type RepoLimits,
} from "./github-token-repo-limits.ts";
import type {
  GitHubAuthDeps,
  GitHubInstallationsDeps,
  PinnedTokenRecheck,
} from "./setup-github-auth.ts";

type InstallationAuthFn = ConstructorParameters<
  typeof GitHubTokenManager
>[0]["auth"];

function appAuthFn(source: GitHubAppSource): InstallationAuthFn {
  const appAuth = createAppAuth({
    appId: source.appId,
    privateKey: source.privateKey,
  });
  return async (params) =>
    appAuth(
      params as Parameters<typeof appAuth>[0],
    ) as ReturnType<InstallationAuthFn>;
}

/**
 * Live app list for the manager: the config bundle's apps. Auth functions are cached per app id + key so an unchanged app
 * keeps its token managers across reconciles; a rotated key gets new ones.
 */
export function createManagedAppsProvider(
  appsRef: Pick<AgentGitHubAppsRef, "get">,
  makeAuth: (source: GitHubAppSource) => InstallationAuthFn = appAuthFn,
): () => ManagedGitHubApp[] {
  let cache = new Map<string, InstallationAuthFn>();
  return () => {
    const next = new Map<string, InstallationAuthFn>();
    const apps = resolveGitHubAppSources(appsRef.get()).map((source) => {
      const key = `${source.appId}\0${source.privateKey}`;
      const auth = next.get(key) ?? cache.get(key) ?? makeAuth(source);
      next.set(key, auth);
      return {
        appId: source.appId,
        priority: source.priority,
        auth,
        pinnedId: source.pinnedId,
      };
    });
    cache = next;
    return apps;
  };
}

/** Tokens are limited to the agent's repos and its plugin marketplace repos. */
function agentRepoLimits(): RepoLimits {
  return buildRepoLimits(agentReposRef.get(), agentMarketplaceSourcesRef.get());
}

/** Each setup attempt builds a new manager; only the newest one heartbeats. */
let stopHeartbeat: (() => void) | undefined;

/**
 * Production installations manager. Apps come from the config bundle
 * (agentGitHubAppsRef).
 */
function createInstallationsManager(
  onTokensChanged: () => void,
  reporter: GitHubInstallationsReporter,
  getRepoLimits: () => RepoLimits | null,
): GitHubInstallationsManager {
  const manager: GitHubInstallationsManager = new GitHubInstallationsManager({
    getApps: createManagedAppsProvider(agentGitHubAppsRef),
    getRepoLimits,
    onEvent: (event) => {
      if (
        event.type === "minted" ||
        (event.type === "mint_failed" && event.revoked === true)
      ) {
        onTokensChanged();
      }
    },
    onChange: (state) => {
      onTokensChanged();
      void reporter.report(state);
    },
  });
  stopHeartbeat?.();
  stopHeartbeat = startInstallationsHeartbeat(reporter, () =>
    manager.getState(),
  );
  return manager;
}

/**
 * Where an agent's GitHub tokens go: the credential broker's memory
 * (CredentialBrokerSupervisor.setAppTokens), never disk.
 */
export interface AppTokenSink {
  publish(input: AppTokenUpdate): void;
}

export interface PatBrokerPublisherOptions {
  sink: AppTokenSink;
  /**
   * The runtime's env; its GH_TOKEN is the agent's PAT when `getPat` is not
   * set. Read at each call.
   */
  env: Record<string, string | undefined>;
  /** True once App auth runs: the App tokens then own the broker's store. */
  isAppActive: () => boolean;
  /**
   * Reads the agent's PAT wherever it is held (GitHubPatHolder.pat: the
   * runtime credential record first, else the env). Replaces `env` when set.
   */
  getPat?: () => string | undefined;
}

/** Whether two optional secrets differ, compared in constant time. */
function patChanged(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a !== b;
  return !secretsEqual(a, b);
}

/**
 * Publishes a PAT agent's token to the broker as its default token,
 * the same sink App tokens use, so the broker serves git, gh and signed push
 * with it for every repo the PAT covers. Call once per config-sync tick, after
 * the env is applied; it publishes only on change (a removed PAT clears the
 * default). Returns true while the broker holds the PAT; the caller then gives
 * model sessions the placeholder (setChildEnvPatHidden) unless the agent is
 * known to have no brokered gh or git route (patHiddenFor).
 */
export function createPatBrokerPublisher(
  opts: PatBrokerPublisherOptions,
): () => boolean {
  let published: string | undefined;
  return () => {
    if (opts.isAppActive()) {
      // The App's tokens replace the default; never clear them.
      published = undefined;
      return false;
    }
    const pat = (opts.getPat ? opts.getPat() : opts.env.GH_TOKEN) || undefined;
    if (patChanged(pat, published)) {
      opts.sink.publish(
        pat === undefined ? { clearDefault: true } : { defaultToken: pat },
      );
      published = pat;
    }
    return pat !== undefined;
  };
}

/**
 * Whether model sessions get the placeholder instead of the PAT
 * (setChildEnvPatHidden), given the broker holds it: always, unless the
 * agent is known to have no brokered gh or git route. An unknown route state
 * (no answer yet, or the broker or admin unreachable) hides it too, so gh and
 * git fail in sessions during a broker outage rather than the PAT reaching
 * them.
 */
export function patHiddenFor(
  patPublished: boolean,
  routes: GitHubRouteState,
): boolean {
  return patPublished && routes !== "unrouted";
}

export interface PatHiddenInput {
  /** The publisher's last result: the broker holds the PAT. */
  patPublished: boolean;
  /** The agent has an enabled gh route (served or not). */
  ghRouteEnabled: boolean;
  /** Child envs route gh through the broker socket (applyGhRouting). */
  ghRouted: boolean;
  /** git's broker rewrite is in place (applyGitBrokerRewrite). */
  gitRouted: boolean;
  /**
   * The agent has an enabled git route (served or not). When absent,
   * `gitRouted` stands in for it.
   */
  gitRouteEnabled?: boolean;
}

/**
 * Whether model sessions get the placeholder instead of the PAT for one known
 * route answer: while the broker holds the PAT and the agent has an enabled gh
 * or git route, whether or not the broker serves it yet. A route the broker
 * does not serve (broker down, socket not ready) keeps the PAT hidden: gh or
 * git then fail in sessions until it serves, but never see the PAT.
 */
export function shouldHidePat(input: PatHiddenInput): boolean {
  return patHiddenFor(input.patPublished, routeStateOf(input));
}

function routeStateOf(input: PatHiddenInput): GitHubRouteState {
  const routed =
    input.ghRouteEnabled || (input.gitRouteEnabled ?? input.gitRouted);
  return routed ? "routed" : "unrouted";
}

/** The broker's served routes for one sync tick (see syncBrokerPatHiding). */
export interface BrokerRoutePlan {
  /** The agent has an enabled gh route (served or not). */
  ghRouteEnabled: boolean;
  /** The gh route the broker holds a credential for; null routes gh direct. */
  ghRouteName: string | null;
  /** The git route the broker holds a credential for; null leaves git direct. */
  gitRouteName: string | null;
}

export interface BrokerPatHidingOptions {
  /**
   * Starts/refreshes the broker and its child-env routing and resolves the
   * served routes. Resolves null when the broker's answer is unknown: the
   * current routing and PAT hiding are kept. Throws when the broker is down.
   */
  refresh: () => Promise<BrokerRoutePlan | null>;
  /** Routes gh through the broker socket; true while gh is routed. */
  applyGhRouting: (routeName: string | null) => boolean;
  /** Applies git's broker rewrite; true while the rewrite is in place. */
  applyGitRouting: (routeName: string | null) => boolean;
  /** The PAT publisher's last result (createPatBrokerPublisher). */
  isPatPublished: () => boolean;
  /** setChildEnvPatHidden. */
  setPatHidden: (hidden: boolean) => void;
  /** Logs a failed sync; it is retried next tick. */
  onError: (err: unknown) => void;
  /**
   * Receives the route state of each known answer (GitHubPatHolder
   * .setRouteState), so the caller keeps the last known state across ticks.
   */
  setRouteState?: (state: GitHubRouteState) => void;
}

/**
 * One credential-broker sync tick: refresh the broker, route gh then git
 * through it, and decide PAT hiding from the answer (shouldHidePat). Never
 * throws. An unknown answer or a failed sync changes nothing: the PAT stays
 * hidden if it was, so a broker error never hands sessions the real PAT; a
 * later served tick decides again.
 */
export async function syncBrokerPatHiding(
  opts: BrokerPatHidingOptions,
): Promise<void> {
  try {
    const plan = await opts.refresh();
    if (plan === null) return;
    const ghRouted = opts.applyGhRouting(plan.ghRouteName);
    const gitRouted = opts.applyGitRouting(plan.gitRouteName);
    const input: PatHiddenInput = {
      patPublished: opts.isPatPublished(),
      ghRouteEnabled: plan.ghRouteEnabled,
      ghRouted,
      gitRouted,
      gitRouteEnabled: plan.gitRouteName !== null,
    };
    opts.setRouteState?.(routeStateOf(input));
    opts.setPatHidden(shouldHidePat(input));
  } catch (err) {
    // The current hiding is kept: sessions never get the PAT back on error.
    opts.onError(err);
  }
}

export interface BuildGitHubAuthDepsOptions {
  /** Where the agent's tokens go (the broker). Absent: none are published. */
  appTokenSink?: AppTokenSink;
  withInstallations?: boolean;
  installationsReporter?: GitHubInstallationsReporter;
}

/**
 * @param opts.withInstallations enable installation discovery (index.ts only).
 */
export function buildGitHubAuthDeps(
  opts: BuildGitHubAuthDepsOptions = {},
): GitHubAuthDeps {
  const sink = opts.appTokenSink;
  const installations: GitHubInstallationsDeps | undefined =
    opts.withInstallations && sink
      ? {
          createManager: (onTokensChanged) =>
            createInstallationsManager(
              onTokensChanged,
              opts.installationsReporter ??
                new NoopGitHubInstallationsReporter(),
              agentRepoLimits,
            ),
          getScopeOwners: () => scopeOwnersOf(agentReposRef),
          publishTokens: (input) => sink.publish(input),
          onActivated: (manager) => githubInstallationsManagerRef.set(manager),
        }
      : undefined;

  return {
    env: process.env as Record<string, string | undefined>,
    getApps: () => resolveGitHubAppSources(agentGitHubAppsRef.get()),
    // Production has no token manager without a repo limit.
    createTokenManager: () => {
      throw new Error("no repo limit: use createLimitedTokenManager");
    },
    createLimitedTokenManager: createGitHubTokenManager,
    getRepoLimits: agentRepoLimits,
    getInstallationOwner: async ({ appId, privateKey, pinnedId }) => {
      if (pinnedId === null) {
        throw new Error("GitHub App has no pinned installation id");
      }
      return fetchInstallationOwner(appId, privateKey, pinnedId);
    },
    getBotIdentity,
    spawnSync: (cmd, args, opts) => {
      const proc = Bun.spawnSync([cmd, ...args], {
        stdio:
          opts.stdio === "inherit"
            ? ["inherit", "inherit", "inherit"]
            : ["pipe", "pipe", "pipe"],
        env: opts.env as Record<string, string>,
      });
      return { status: proc.exitCode };
    },
    // Single-installation path: the default token only; the broker serves it
    // for every owner while it holds no per-owner tokens
    // (AppTokenStore.tokenFor).
    ...(sink
      ? {
          publishToken: (token: string) =>
            sink.publish({ defaultToken: token }),
          clearToken: () => sink.publish({ clearDefault: true }),
          // The config-sync tick re-checks the pinned token's repo limit.
          onPinnedActivated: (handle: PinnedTokenRecheck) =>
            githubInstallationsManagerRef.set(handle),
        }
      : {}),
    installations,
  };
}
