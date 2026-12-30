/**
 * runtime/credential-broker-supervisor.ts
 *
 * Runs the credential broker (credential-broker-main.ts) as a child of the
 * runtime, with the same lifecycle as the MCP proxy
 * (hardened-child-supervisor.ts): minimal env, fixed argv, non-dumpable
 * child verified from outside before the runtime key goes over stdin,
 * refreshed on every config-sync tick, restarted when it died.
 *
 * Opt-in: with `shouldRun`, a refresh only starts a broker that is not
 * running when it resolves true (the agent has enabled http credential
 * routes). Until then nothing is spawned and nothing changes for the agent.
 * A running broker keeps running and re-fetches its routes on refresh.
 */

import type { AgentIdentity } from "@app-vitals/agent-lib/sentry";
import { fileURLToPath } from "node:url";
import { CREDENTIAL_BROKER_DEFAULT_PORT } from "./credential-broker.ts";
import {
  AppTokenStore,
  type AppTokenUpdate,
} from "./credential-broker-app-tokens.ts";
import {
  encodeBrokerHandoff,
  encodeTokensCommand,
  pickBrokerRuntimeEnv,
} from "./credential-broker-protocol.ts";
import {
  HardenedChildSupervisor,
  type SpawnHardenedChild,
} from "./hardened-child-supervisor.ts";

const DEFAULT_ENTRY_SCRIPT = fileURLToPath(
  new URL("./credential-broker-main.ts", import.meta.url),
);

/**
 * The broker port from `SHIPWRIGHT_CREDENTIAL_BROKER_PORT`: an integer in
 * 1-65535, else the default (3462).
 */
export function resolveCredentialBrokerPort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") {
    return CREDENTIAL_BROKER_DEFAULT_PORT;
  }
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 65_535
    ? n
    : CREDENTIAL_BROKER_DEFAULT_PORT;
}

interface CredentialBrokerSupervisorOptions {
  apiUrl: string;
  agentId: string;
  /** The runtime-kind key; handed to the child over stdin only. */
  apiKey: string;
  /** The agent's name and account, once its configuration is loaded. */
  identity?: () => AgentIdentity;
  /** Loopback port for the broker; 0 picks an ephemeral one. */
  port?: number;
  /**
   * Absolute path of the gh unix socket the broker serves
   * (credential-broker-gh-socket.ts). Absent: no socket.
   */
  ghSocketPath?: string;
  /** Gate for starting a broker that is not running (opt-in rollout). */
  shouldRun?: () => Promise<boolean>;
  /**
   * Source of the values handed to the broker for `platform:` routes admin
   * resolves empty (only BROKER_RUNTIME_ENV_NAMES are taken); read at each
   * (re)start. Defaults to process.env.
   */
  runtimeEnv?: Record<string, string | undefined>;
  /** Source of the allowlisted child env; defaults to process.env. */
  parentEnv?: Record<string, string | undefined>;
  spawn?: SpawnHardenedChild;
  isLockedDown?: (pid: number) => boolean;
  bunPath?: string;
  entryScript?: string;
  /** Bound on start-up and on each refresh acknowledgement. */
  timeoutMs?: number;
  log?: (message: string) => void;
}

export class CredentialBrokerSupervisor {
  private readonly child: HardenedChildSupervisor;
  private readonly shouldRun?: () => Promise<boolean>;
  private stopped = false;
  /** Latest App tokens: replayed in the handoff of every (re)started child. */
  private readonly appTokens = new AppTokenStore();

  constructor(options: CredentialBrokerSupervisorOptions) {
    this.shouldRun = options.shouldRun;
    this.child = new HardenedChildSupervisor({
      label: "credential-broker",
      logSubject: "[credential-broker] broker",
      entryScript: options.entryScript ?? DEFAULT_ENTRY_SCRIPT,
      handoff: () =>
        encodeBrokerHandoff({
          apiUrl: options.apiUrl,
          agentId: options.agentId,
          apiKey: options.apiKey,
          ...options.identity?.(),
          port: options.port ?? CREDENTIAL_BROKER_DEFAULT_PORT,
          runtimeEnv: pickBrokerRuntimeEnv(options.runtimeEnv ?? process.env),
          ...(options.ghSocketPath
            ? { ghSocketPath: options.ghSocketPath }
            : {}),
          ...(this.appTokens.isEmpty
            ? {}
            : { appTokens: this.appTokens.snapshot() }),
        }),
      identity: options.identity,
      parentEnv: options.parentEnv,
      spawn: options.spawn,
      isLockedDown: options.isLockedDown,
      bunPath: options.bunPath,
      timeoutMs: options.timeoutMs,
      log: options.log,
    });
  }

  /** Loopback port of the running broker, or null when it is not running. */
  get port(): number | null {
    return this.child.port;
  }

  /** Pid of the running broker child, or null when it is not running. */
  get pid(): number | null {
    return this.child.pid;
  }

  /**
   * Hands a GitHub App mint/refresh result to the broker, which holds it in
   * memory only. Kept here too so a restarted broker gets the latest tokens
   * in its handoff.
   */
  setAppTokens(update: AppTokenUpdate): void {
    this.appTokens.apply(update);
    this.child.send(encodeTokensCommand(this.appTokens.snapshot()));
  }

  /** Starts the broker regardless of `shouldRun`. Rejects on failure. */
  start(): Promise<void> {
    return this.child.start();
  }

  /**
   * One config-sync tick: refreshes a running broker; otherwise starts one
   * when `shouldRun` (if set) says the agent has routes.
   */
  async refresh(): Promise<void> {
    if (this.stopped) return;
    if (!this.child.isRunning && this.shouldRun && !(await this.shouldRun())) {
      return;
    }
    if (this.stopped) return;
    await this.child.refresh();
    // Heals an update that landed while the child was still starting.
    if (!this.appTokens.isEmpty) {
      this.child.send(encodeTokensCommand(this.appTokens.snapshot()));
    }
  }

  /** Stops the broker for good. */
  stop(): Promise<void> {
    this.stopped = true;
    return this.child.stop();
  }
}
