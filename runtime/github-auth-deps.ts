/**
 * agent/src/runtime/github-auth-deps.ts
 *
 * Builds the production GitHubAuthDeps for setupGitHubAuth() — shared by
 * entrypoint-main.ts (one-shot boot call, Step 5) and index.ts
 * (retry-on-tick via github-auth-startup.ts's startGitHubAuthIfPossible())
 * so the two separate processes wire identical spawnSync/writeToken/
 * tokenPath/credentialHelperPath behavior instead of duplicating it.
 *
 * Only index.ts enables installation discovery (`withInstallations`): it owns
 * repo scope (agentReposRef) and the per-owner `gh-token.d/` files. The
 * entrypoint process keeps the single pinned-installation path, whose
 * refresh rewrites `gh-token` only so it never clobbers index.ts's per-owner
 * files.
 */

import { join } from "node:path";
import { createAppAuth } from "@octokit/auth-app";
import {
  type AgentGitHubAppsRef,
  agentGitHubAppsRef,
  type GitHubAppSource,
  resolveGitHubAppSources,
} from "./agent-github-apps-ref.ts";
import { agentMarketplaceSourcesRef } from "./agent-marketplace-sources-ref.ts";
import { agentReposRef } from "./agent-repos-ref.ts";
import {
  removeTokenFiles,
  type TokenFilesInput,
  writeFileAtomic,
  writeTokenFiles,
} from "./gh-token-files.ts";
import {
  createGitHubTokenManager,
  type GitHubTokenManager,
  getBotIdentity,
} from "./github-app-auth.ts";
import {
  githubInstallationsManagerRef,
  scopeOwnersOf,
} from "./github-auth-startup.ts";
import {
  buildRepoLimits,
  type RepoLimits,
} from "./github-token-repo-limits.ts";
import {
  GitHubInstallationsManager,
  type ManagedGitHubApp,
} from "./github-installations.ts";
import {
  type GitHubInstallationsReporter,
  NoopGitHubInstallationsReporter,
  startInstallationsHeartbeat,
} from "./github-installations-reporter.ts";
import type {
  GitHubAuthDeps,
  GitHubInstallationsDeps,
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

/**
 * Production installations manager. Apps come from the config bundle
 * (agentGitHubAppsRef).
 */
function createInstallationsManager(
  onTokensChanged: () => void,
  reporter: GitHubInstallationsReporter,
  getRepoLimits?: () => RepoLimits | null,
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
  startInstallationsHeartbeat(reporter, () => manager.getState());
  return manager;
}

/**
 * Where a routed agent's GitHub App tokens go instead of disk: the credential
 * broker's memory (CredentialBrokerSupervisor.setAppTokens).
 */
export interface AppTokenSink {
  /** True while the agent has a git route using the `github-app` credential. */
  isRouted(): boolean;
  publish(input: TokenFilesInput): void;
}

/**
 * The token writer setupGitHubAuth drives. Unrouted agents (or no sink) get
 * the file layer unchanged; for a routed agent the tokens go to the sink and
 * any token files from before it was routed are removed.
 */
export function createTokenWriter(
  agentHome: string,
  sink?: AppTokenSink,
): (input: TokenFilesInput) => void {
  return (input) => {
    if (sink?.isRouted()) {
      sink.publish(input);
      removeTokenFiles(agentHome);
      return;
    }
    writeTokenFiles(agentHome, input);
  };
}

export interface PatBrokerPublisherOptions {
  sink: AppTokenSink;
  /** The runtime's env; GH_TOKEN is the agent's PAT. Read at each call. */
  env: Record<string, string | undefined>;
  /** True once App auth runs: the App tokens then own the broker's store. */
  isAppActive: () => boolean;
}

/**
 * Publishes a routed PAT agent's token to the broker as its default token,
 * the same sink App tokens use, so the broker serves git, gh and signed push
 * with it for every repo the PAT covers. The runtime keeps its own copy in
 * env. Call once per config-sync tick, after the env is applied; it publishes
 * only on change. Returns true while the broker holds the PAT; the caller
 * hides it from model sessions (setChildEnvPatHidden) once the broker serves
 * the session's routes (shouldHidePat).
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
    const pat = opts.sink.isRouted()
      ? opts.env.GH_TOKEN || undefined
      : undefined;
    if (pat !== published) {
      opts.sink.publish(
        pat === undefined ? { clearDefault: true } : { defaultToken: pat },
      );
      published = pat;
    }
    return pat !== undefined;
  };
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
}

/**
 * Whether model sessions get the placeholder instead of the PAT
 * (setChildEnvPatHidden). Only while the broker serves what the session
 * needs: gh through the socket when the agent has a gh route, otherwise git
 * through the rewrite (direct gh then fails by design until the gh group is
 * on). A gh route the broker is not serving yet (broker down, socket not
 * ready) keeps the real PAT, so gh never calls GitHub with the placeholder.
 */
export function shouldHidePat(input: PatHiddenInput): boolean {
  if (!input.patPublished) return false;
  return input.ghRouteEnabled ? input.ghRouted : input.gitRouted;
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
}

/**
 * One credential-broker sync tick: refresh the broker, route gh then git
 * through it, and hide the PAT from sessions only once shouldHidePat confirms
 * the broker serves their routes. Never throws: any failure gives sessions
 * the real PAT back until a later sync confirms the broker serves again.
 */
export async function syncBrokerPatHiding(
  opts: BrokerPatHidingOptions,
): Promise<void> {
  try {
    const plan = await opts.refresh();
    if (plan === null) return;
    const ghRouted = opts.applyGhRouting(plan.ghRouteName);
    const gitRouted = opts.applyGitRouting(plan.gitRouteName);
    opts.setPatHidden(
      shouldHidePat({
        patPublished: opts.isPatPublished(),
        ghRouteEnabled: plan.ghRouteEnabled,
        ghRouted,
        gitRouted,
      }),
    );
  } catch (err) {
    // Sessions keep the real PAT until a sync confirms the broker serves.
    opts.setPatHidden(false);
    opts.onError(err);
  }
}

export interface BuildGitHubAuthDepsOptions {
  /** Routes a routed agent's tokens to the broker instead of token files. */
  appTokenSink?: AppTokenSink;
  withInstallations?: boolean;
  installationsReporter?: GitHubInstallationsReporter;
}

/**
 * @param agentHome persistent agent home dir — the token file lives at `${agentHome}/gh-token`.
 * @param scriptsBin directory containing `git-credential-shipwright.sh`.
 * @param opts.withInstallations enable installation discovery (index.ts only).
 */
export function buildGitHubAuthDeps(
  agentHome: string,
  scriptsBin: string,
  opts: BuildGitHubAuthDepsOptions = {},
): GitHubAuthDeps {
  const tokenPath = join(agentHome, "gh-token");

  const installations: GitHubInstallationsDeps | undefined =
    opts.withInstallations
      ? {
          createManager: (onTokensChanged) =>
            createInstallationsManager(
              onTokensChanged,
              opts.installationsReporter ??
                new NoopGitHubInstallationsReporter(),
              // Routed agents only: tokens limited to the agent's repos and
              // its plugin marketplace repos.
              () =>
                opts.appTokenSink?.isRouted()
                  ? buildRepoLimits(
                      agentReposRef.get(),
                      agentMarketplaceSourcesRef.get(),
                    )
                  : null,
            ),
          getScopeOwners: () => scopeOwnersOf(agentReposRef),
          writeTokenFiles: createTokenWriter(agentHome, opts.appTokenSink),
          onActivated: (manager) => githubInstallationsManagerRef.set(manager),
        }
      : undefined;

  return {
    env: process.env as Record<string, string | undefined>,
    getApps: () => resolveGitHubAppSources(agentGitHubAppsRef.get()),
    createTokenManager: createGitHubTokenManager,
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
    // Single-installation path: `gh-token` only — `gh-token.d/` belongs to
    // the installations manager (see module docstring).
    writeToken: (token: string) => {
      if (opts.appTokenSink?.isRouted()) {
        // Default token only: the broker serves it for every owner while it
        // holds no per-owner tokens (AppTokenStore.tokenFor). This drops any
        // per-owner tokens held, which are stale on this path anyway (the
        // installations manager that refreshes them was never started).
        opts.appTokenSink.publish({ defaultToken: token });
        removeTokenFiles(agentHome);
        return;
      }
      writeFileAtomic(tokenPath, token);
    },
    tokenPath,
    credentialHelperPath: join(scriptsBin, "git-credential-shipwright.sh"),
    installations,
  };
}
