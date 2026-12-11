/**
 * runtime/gh-routing.ts
 *
 * Configures the real `gh` for an agent whose `gh` route the credential
 * broker serves (docs/credential-broker-gh-spike.md). The broker listens on a
 * unix socket (credential-broker-gh-socket.ts) and adds the credential; the
 * runtime only writes a `gh` config directory whose `http_unix_socket` names
 * that socket and tells child envs to use it (setChildEnvGhRouting in
 * lib/child-env.ts: GH_CONFIG_DIR plus a placeholder GH_TOKEN). The config
 * holds no token. The command broker URL is not set.
 *
 * The config directory is separate from the user's own gh config, so
 * unrouted `gh` calls (and a switched-off group) are untouched.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ChildEnvGhRouting,
  setChildEnvGhRouting,
} from "@app-vitals/agent-lib/child-env";

/** File names inside the gh config directory. */
export const GH_CONFIG_FILE: string = "config.yml";
export const GH_HOSTS_FILE: string = "hosts.yml";

export interface WriteGhConfigOptions {
  /** The `GH_CONFIG_DIR` to write (created 0700 if missing). */
  configDir: string;
  /** Absolute path of the broker's gh socket. */
  socketPath: string;
}

/** Writes the gh config that sends every request to the broker socket. */
export function writeGhConfig(options: WriteGhConfigOptions): void {
  const { configDir, socketPath } = options;
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(configDir, GH_CONFIG_FILE),
    `git_protocol: https\nprompt: disabled\nhttp_unix_socket: ${socketPath}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    join(configDir, GH_HOSTS_FILE),
    `github.com:\n    git_protocol: https\n    http_unix_socket: ${socketPath}\n`,
    { mode: 0o600 },
  );
}

export interface ApplyGhRoutingOptions {
  /** Name of the agent's enabled, credentialed gh route; null when none. */
  routeName: string | null;
  /** Port of the running broker; null when it is not running. */
  port: number | null;
  configDir: string;
  socketPath: string;
  /** Installs the routing (setChildEnvGhRouting by default). */
  apply?: (routing: ChildEnvGhRouting | null) => void;
  /** True when something listens at the socket path; defaults to existsSync. */
  socketReady?: (path: string) => boolean;
  log?: (message: string) => void;
}

/**
 * Asserts gh routing on every sync while the agent has a credentialed gh
 * route, a running broker and a socket to talk to; otherwise removes the
 * config and clears the routing so gh goes direct as before. Never throws.
 * Returns true only when child envs now route gh through the broker.
 */
export function applyGhRouting(options: ApplyGhRoutingOptions): boolean {
  const apply = options.apply ?? setChildEnvGhRouting;
  const socketReady = options.socketReady ?? existsSync;
  const log = options.log ?? ((m) => console.warn(m));
  try {
    if (
      options.routeName !== null &&
      options.port !== null &&
      socketReady(options.socketPath)
    ) {
      writeGhConfig(options);
      apply({ configDir: options.configDir });
      return true;
    }
    apply(null);
    rmSync(options.configDir, { recursive: true, force: true });
  } catch {
    log("[credential-broker] gh config setup failed (non-fatal)");
    try {
      apply(null);
    } catch {}
  }
  return false;
}
