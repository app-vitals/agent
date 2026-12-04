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
import { agentReposRef } from "./agent-repos-ref.ts";
import { writeFileAtomic, writeTokenFiles } from "./gh-token-files.ts";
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
 * Live app list for the manager: the config bundle's apps, else the GH_APP_*
 * env app. Auth functions are cached per app id + key so an unchanged app
 * keeps its token managers across reconciles; a rotated key gets new ones.
 */
export function createManagedAppsProvider(
  appsRef: Pick<AgentGitHubAppsRef, "get">,
  env: Readonly<Record<string, string | undefined>>,
  makeAuth: (source: GitHubAppSource) => InstallationAuthFn = appAuthFn,
): () => ManagedGitHubApp[] {
  let cache = new Map<string, InstallationAuthFn>();
  return () => {
    const next = new Map<string, InstallationAuthFn>();
    const apps = resolveGitHubAppSources(appsRef.get(), env).map((source) => {
      const key = `${source.appId}\0${source.privateKey}`;
      const auth = next.get(key) ?? cache.get(key) ?? makeAuth(source);
      next.set(key, auth);
      return {
        appId: source.fromConfig ? source.appId : null,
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
 * (agentGitHubAppsRef), falling back to live GH_APP_* env vars.
 */
function createInstallationsManager(
  onTokensChanged: () => void,
  reporter: GitHubInstallationsReporter,
): GitHubInstallationsManager {
  const manager: GitHubInstallationsManager = new GitHubInstallationsManager({
    getApps: createManagedAppsProvider(agentGitHubAppsRef, process.env),
    onEvent: (event) => {
      if (event.type === "minted") onTokensChanged();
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
 * @param agentHome persistent agent home dir — the token file lives at `${agentHome}/gh-token`.
 * @param scriptsBin directory containing `git-credential-shipwright.sh`.
 * @param opts.withInstallations enable installation discovery (index.ts only).
 */
export function buildGitHubAuthDeps(
  agentHome: string,
  scriptsBin: string,
  opts: {
    withInstallations?: boolean;
    installationsReporter?: GitHubInstallationsReporter;
  } = {},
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
            ),
          getScopeOwners: () => scopeOwnersOf(agentReposRef),
          writeTokenFiles: (input) => writeTokenFiles(agentHome, input),
          onActivated: (manager) => githubInstallationsManagerRef.set(manager),
        }
      : undefined;

  return {
    env: process.env as Record<string, string | undefined>,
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
      writeFileAtomic(tokenPath, token);
    },
    tokenPath,
    credentialHelperPath: join(scriptsBin, "git-credential-shipwright.sh"),
    installations,
  };
}
