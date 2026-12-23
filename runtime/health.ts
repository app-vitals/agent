import type { Server } from "bun";
import { Hono } from "hono";
import { UNKNOWN_CLAUDE_CODE_VERSION } from "./claude-version.ts";
import {
  type RuntimeCliVersions,
  selectActiveCliVersion,
} from "./cli-version.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { resolveRuntime } from "./dispatching-runner.ts";
import { pluginSyncState } from "./plugins/sync-status.ts";
import type { PluginManager } from "./plugins/types.ts";

export interface SlackState {
  connected: boolean;
  downSince: number | null;
}

/**
 * Shared connection state — mutated by index.ts as Slack socket connects/disconnects.
 *
 * `downSince` is the epoch-ms timestamp of the connected→disconnected transition
 * (anchored to the FIRST drop, see markSlackDisconnected), or `null` when the
 * socket is up or has never connected. It is the anchor for the grace-window
 * wedge detection in /health.
 */
export const slackState: SlackState = {
  connected: false,
  downSince: null,
};

export interface ClaudeVersionState {
  version: string;
}

/** Claude Code CLI version detected at startup (set by index.ts); reported in /health. */
export const claudeVersionState: ClaudeVersionState = {
  version: UNKNOWN_CLAUDE_CODE_VERSION,
};

export interface CliVersionState {
  versions: Partial<RuntimeCliVersions>;
}

/**
 * Every runtime's CLI version, probed at startup (set by boot.ts). /health
 * picks the live runtime's entry on each request, so a config-sync runtime
 * switch reports the right CLI without a restart.
 */
export const cliVersionState: CliVersionState = { versions: {} };

export interface PluginHealthState {
  /** Manager for the live runtime; set at boot. Unset leaves the plugin fields out of /health. */
  current: (() => PluginManager) | null;
}

/** Source of the plugin fields in /health (installed versions come from the active runtime's manager). */
export const pluginHealthState: PluginHealthState = { current: null };

/** Installed plugin versions keyed by `plugin@marketplace`; the newest recorded install wins. */
function installedPluginVersions(
  manager: PluginManager,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const plugins = manager.readInstalledState()?.plugins ?? {};
  for (const [spec, entries] of Object.entries(plugins)) {
    const version = entries?.[entries.length - 1]?.version;
    out[spec] = typeof version === "string" && version ? version : null;
  }
  return out;
}

/**
 * Additive /health fields: the plugin runtime, installed plugin versions and the
 * last plugin sync outcome. Empty until boot wires `pluginHealthState`, so the
 * pre-existing response shape is untouched. Never throws.
 */
export function pluginHealthFields(): Record<string, unknown> {
  const current = pluginHealthState.current;
  if (!current) return {};
  try {
    const manager = current();
    return {
      pluginRuntime: manager.runtime,
      plugins: installedPluginVersions(manager),
      pluginSync: pluginSyncState.last,
    };
  } catch (err) {
    console.warn(`[agent:health] could not read plugin state: ${err}`);
    return {};
  }
}

/**
 * How long the Slack socket may stay down before /health reports unhealthy (500).
 * Sized above the liveness probe blip tolerance so transient reconnects don't
 * trip the probe, while a sustained wedge does. K8s liveness on /health is
 * periodSeconds=30, failureThreshold=3 — ~90s of failures triggers a restart.
 */
export const SLACK_DOWN_GRACE_MS: number = 90_000;

/** Default port for the dedicated health server (SHIPWRIGHT_HEALTH_PORT). */
export const DEFAULT_HEALTH_PORT: number = 3459;

/** Mark the Slack socket as connected and clear the down-timer. */
export function markSlackConnected(): void {
  slackState.connected = true;
  slackState.downSince = null;
}

/**
 * Mark the Slack socket as disconnected.
 *
 * Anchors `downSince` to the FIRST drop only — repeated `error`/`disconnecting`
 * events while already down must not keep resetting the timer (that would let a
 * flapping-but-wedged socket extend the grace window indefinitely).
 */
export function markSlackDisconnected(clock: Clock): void {
  slackState.connected = false;
  if (slackState.downSince === null) {
    slackState.downSince = clock.now().getTime();
  }
}

/**
 * Create a minimal Hono health app for container liveness probes.
 *
 * GET /health → 200 { status: "ok" }
 *
 * No Slack state — the Shipwright reference agent is a CLI runner, not a
 * long-lived Slack socket process.
 */
export function createHealthApp(): Hono {
  const app = new Hono();
  app.get("/health", (c) => c.json({ status: "ok" }));
  return app;
}

/**
 * Start a minimal HTTP health server for K8s liveness probes.
 *
 * GET /health → 200 { ok: true, slack: "connected" | "disconnected", claudeCodeVersion, runtime, cliVersion[, pluginRuntime, plugins, pluginSync] }
 *              → 500 { ok: false, slack: "disconnected", claudeCodeVersion, runtime, cliVersion } when
 *                the socket has been down longer than `graceMs` (sustained wedge)
 * Every other route (including GET/POST /cron) → 404. Cron jobs run through the
 * in-process scheduler and `cron-run-now.ts`, never over HTTP.
 *
 * /health returns 500 ONLY when the Slack socket has been continuously down for
 * longer than `graceMs` — this is the self-heal path: a sustained wedge trips the
 * K8s liveness probe → pod restart → fresh socket. Transient reconnect blips and
 * the not-yet-connected startup window (downSince === null) stay 200 so the pod
 * is not killed during normal reconnects or cold start.
 */
export function startHealthServer(
  port: number,
  clock: Clock = SystemClock(),
  graceMs: number = SLACK_DOWN_GRACE_MS,
): Server<undefined> {
  return Bun.serve({
    port,
    fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === "/health" && req.method === "GET") {
        // claudeCodeVersion stays the Claude CLI; runtime + cliVersion follow
        // the live runtime setting, read per request.
        const active = selectActiveCliVersion(
          cliVersionState.versions,
          resolveRuntime(),
        );
        const wedged =
          !slackState.connected &&
          slackState.downSince !== null &&
          clock.now().getTime() - slackState.downSince > graceMs;
        if (wedged) {
          return Response.json(
            {
              ok: false,
              slack: "disconnected",
              claudeCodeVersion: claudeVersionState.version,
              runtime: active.runtime,
              cliVersion: active.version,
              ...pluginHealthFields(),
            },
            { status: 500 },
          );
        }
        return Response.json({
          ok: true,
          slack: slackState.connected ? "connected" : "disconnected",
          claudeCodeVersion: claudeVersionState.version,
          runtime: active.runtime,
          cliVersion: active.version,
          ...pluginHealthFields(),
        });
      }

      return new Response("Not Found", { status: 404 });
    },
  });
}
