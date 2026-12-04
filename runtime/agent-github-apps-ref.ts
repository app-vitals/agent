/**
 * runtime/agent-github-apps-ref.ts
 *
 * A tiny mutable box holding the `apps` array from the most recently synced
 * config bundle (decrypted keys, priority order), so the installations
 * manager reads a live view on every reconcile without closing over one
 * syncConfig() tick. Absent until the first successful sync, and when talking
 * to an admin that does not send `apps`.
 *
 * resolveGitHubAppSources() is the pure "which apps does discovery run for"
 * decision: the bundle apps when present and non-empty, else the single
 * GH_APP_* env app (the pre-multi-app path).
 */

import type { AgentConfigResponse } from "@app-vitals/agent-admin";

export type AgentConfigGitHubApp = NonNullable<
  AgentConfigResponse["apps"]
>[number];

export interface AgentGitHubAppsRef {
  get(): AgentConfigGitHubApp[] | undefined;
  set(apps: AgentConfigGitHubApp[] | undefined): void;
}

export function createAgentGitHubAppsRef(): AgentGitHubAppsRef {
  let current: AgentConfigGitHubApp[] | undefined;
  return {
    get: () => current,
    set(apps) {
      current = apps;
    },
  };
}

/** Process-wide ref written by boot's syncConfig() on every successful tick. */
export const agentGitHubAppsRef: AgentGitHubAppsRef =
  createAgentGitHubAppsRef();

export interface GitHubAppSource {
  appId: string;
  /** False for the GH_APP_* env fallback, whose snapshot carries no appId. */
  fromConfig: boolean;
  /** Lowest wins when two apps are installed on the same owner. */
  priority: number;
  privateKey: string;
  pinnedId: number | null;
}

function parsePin(value: string | null | undefined): number | null {
  const pin = Number(value);
  return Number.isInteger(pin) && pin > 0 ? pin : null;
}

function normalizeKey(key: string): string {
  return key.replace(/\\n/g, "\n");
}

/**
 * The apps installation discovery runs for, lowest priority number first
 * (stable for ties). Bundle apps win when non-empty; otherwise the GH_APP_*
 * env app, or nothing when the env is incomplete.
 */
export function resolveGitHubAppSources(
  apps: readonly AgentConfigGitHubApp[] | undefined,
  env: Readonly<Record<string, string | undefined>>,
): GitHubAppSource[] {
  if (apps && apps.length > 0) {
    return apps
      .filter((a) => Boolean(a.appId && a.privateKey))
      .map((a) => ({
        appId: a.appId,
        fromConfig: true,
        priority: a.priority,
        privateKey: normalizeKey(a.privateKey),
        pinnedId: parsePin(a.installationId),
      }))
      .sort((a, b) => a.priority - b.priority);
  }
  if (!env.GH_APP_ID || !env.GH_APP_PRIVATE_KEY) return [];
  return [
    {
      appId: env.GH_APP_ID,
      fromConfig: false,
      priority: 0,
      privateKey: normalizeKey(env.GH_APP_PRIVATE_KEY),
      pinnedId: parsePin(env.GH_APP_INSTALLATION_ID),
    },
  ];
}
