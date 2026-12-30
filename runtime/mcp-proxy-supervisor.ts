/**
 * runtime/mcp-proxy-supervisor.ts
 *
 * Runs the MCP proxy (mcp-proxy-main.ts) as a child of the runtime and
 * registers it as Claude's MCP server.
 *
 * - The child gets a minimal allowlisted env and a fixed argv: the runtime key
 *   is never in either. It makes itself non-dumpable and says `locked`; the
 *   supervisor re-checks that from outside (/proc/<pid>/environ no longer ours)
 *   and only then writes the handoff (admin URL, agent id, runtime key) to the
 *   child's stdin. A child that is not locked down is killed, never handed the
 *   key.
 * - Once the child reports `ready` with its loopback port, the supervisor
 *   writes one MCP entry, `proxy` → `http://127.0.0.1:<port>/mcp`, into
 *   ~/.claude.json. The entry holds no credential.
 * - `refresh()` is called from the runtime's config sync (~60s): it tells the
 *   child to re-fetch its registry and waits for the acknowledgement, re-asserts
 *   the ~/.claude.json entry, and restarts a child that died.
 *
 * The protocol is in mcp-proxy-protocol.ts; the spawn/lockdown/handoff/
 * refresh lifecycle is shared with the credential broker
 * (hardened-child-supervisor.ts).
 */

import type { AgentIdentity } from "@app-vitals/agent-lib/sentry";
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import { writeCodexConfig } from "./codex-config.ts";
import {
  buildHardenedChildEnv,
  HardenedChildSupervisor,
} from "./hardened-child-supervisor.ts";
import { filterProxyLogLine } from "./mcp-proxy-log-forward.ts";
import { stripNonProxyMcpEntries } from "./mcp-proxy-namespace.ts";
import { encodeHandoff } from "./mcp-proxy-protocol.ts";

/** The single MCP entry name Claude sees; tools are `mcp__proxy__{backend}__{tool}`. */
export const MCP_PROXY_ENTRY_NAME: string = "proxy";

// ─── ~/.claude.json ───────────────────────────────────────────────────────────

/** Follows a symlink chain to the file that should be written (may not exist). */
function resolveWriteTarget(path: string): string {
  let current = path;
  for (let i = 0; i < 16; i++) {
    let isLink = false;
    try {
      isLink = lstatSync(current).isSymbolicLink();
    } catch {
      return current; // does not exist yet
    }
    if (!isLink) return current;
    current = resolve(dirname(current), readlinkSync(current));
  }
  throw new Error("mcp-proxy: too many symlinks at the Claude config path");
}

/**
 * Sets `mcpServers.proxy` in Claude's user config (`~/.claude.json`) to the
 * proxy's loopback URL, keeping every other key. Writes through the
 * ~/.claude.json symlink (setup.ts points it at $AGENT_HOME/claude.json) with
 * a same-directory temp file and rename. Returns true when the file changed.
 * Throws, leaving the file untouched, when it exists but is not valid JSON.
 *
 * Other `mcpServers` entries are left as they are; removing them is a
 * separate, logged step.
 */
export function writeProxyMcpEntry(
  claudeJsonPath: string,
  url: string,
): boolean {
  const target = resolveWriteTarget(claudeJsonPath);
  let config: Record<string, unknown> = {};
  let raw: string | null = null;
  try {
    raw = readFileSync(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (raw !== null && raw.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(
        "mcp-proxy: Claude config is not valid JSON; not registering the proxy",
      );
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error(
        "mcp-proxy: Claude config is not a JSON object; not registering the proxy",
      );
    }
    config = parsed as Record<string, unknown>;
  }

  const entry = { type: "http", url };
  const existing = config.mcpServers;
  const servers =
    typeof existing === "object" &&
    existing !== null &&
    !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  if (JSON.stringify(servers[MCP_PROXY_ENTRY_NAME]) === JSON.stringify(entry)) {
    return false;
  }
  config.mcpServers = { ...servers, [MCP_PROXY_ENTRY_NAME]: entry };

  const tmp = join(
    dirname(target),
    `.claude.json.mcp-proxy-${process.pid}-${Date.now()}.tmp`,
  );
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, target);
  return true;
}

// ─── Child env ────────────────────────────────────────────────────────────────

/**
 * Env the proxy child may inherit: enough to run bun, spawn stdio backends and
 * reach the network. No credential is ever on the allowlist.
 */
export function buildProxyChildEnv(
  parentEnv: Record<string, string | undefined>,
): Record<string, string> {
  return buildHardenedChildEnv(parentEnv);
}

// ─── Supervisor ───────────────────────────────────────────────────────────────

interface ProxyChildProcessStdin {
  write(data: string): void;
  end(): void;
}

/** The parts of a spawned child the supervisor uses. */
export interface ProxyChildProcess {
  readonly pid: number;
  readonly stdin: ProxyChildProcessStdin;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): void;
}

type SpawnProxyChild = (
  cmd: string[],
  env: Record<string, string>,
  forwardStderr?: boolean,
) => ProxyChildProcess;

const DEFAULT_ENTRY_SCRIPT = fileURLToPath(
  new URL("./mcp-proxy-main.ts", import.meta.url),
);

interface McpProxySupervisorOptions {
  apiUrl: string;
  agentId: string;
  /** The runtime-kind key; handed to the child over stdin only. */
  apiKey: string;
  /** The agent's name and account, once its configuration is loaded. */
  identity?: () => AgentIdentity;
  /**
   * The Slack bot token, read when the child starts and handed over stdin
   * with the key (never env or argv). Absent or empty: no Slack backend.
   */
  slackBotToken?: () => string | undefined;
  /** Claude's user config, normally `$HOME/.claude.json`. */
  claudeJsonPath: string;
  /**
   * Codex's `$CODEX_HOME/config.toml`. When set, the proxy is also registered
   * there as `[mcp_servers.proxy]`; absent, only the Claude entry is written.
   */
  codexConfigPath?: string;
  /** Source of the allowlisted child env; defaults to process.env. */
  parentEnv?: Record<string, string | undefined>;
  spawn?: SpawnProxyChild;
  isLockedDown?: (pid: number) => boolean;
  bunPath?: string;
  entryScript?: string;
  /** Bound on start-up and on each refresh acknowledgement. */
  timeoutMs?: number;
  log?: (message: string) => void;
}

export class McpProxySupervisor {
  private readonly options: McpProxySupervisorOptions;
  private readonly log: (message: string) => void;
  private readonly child: HardenedChildSupervisor;

  constructor(options: McpProxySupervisorOptions) {
    this.options = options;
    this.log = options.log ?? ((m) => console.log(m));
    this.child = new HardenedChildSupervisor({
      label: "mcp-proxy",
      logSubject: "[mcp-proxy] proxy",
      entryScript: options.entryScript ?? DEFAULT_ENTRY_SCRIPT,
      handoff: () =>
        encodeHandoff({
          apiUrl: options.apiUrl,
          agentId: options.agentId,
          apiKey: options.apiKey,
          ...options.identity?.(),
          slackBotToken: options.slackBotToken?.() || undefined,
        }),
      onReady: (port) => this.register(port),
      identity: options.identity,
      parentEnv: options.parentEnv,
      spawn: options.spawn,
      isLockedDown: options.isLockedDown,
      bunPath: options.bunPath,
      timeoutMs: options.timeoutMs,
      log: this.log,
      filterStderr: filterProxyLogLine,
    });
  }

  /** Loopback port of the running proxy, or null when it is not running. */
  get port(): number | null {
    return this.child.port;
  }

  /** Pid of the running proxy child, or null when it is not running. */
  get pid(): number | null {
    return this.child.pid;
  }

  /** Starts the child and registers it. Rejects (child killed) on failure. */
  start(): Promise<void> {
    return this.child.start();
  }

  /**
   * One config-sync tick: (re)starts a missing child, asks a running one to
   * re-fetch its registry and waits for it, and re-asserts the
   * ~/.claude.json entry.
   */
  refresh(): Promise<void> {
    return this.child.refresh();
  }

  /** Stops the child for good. */
  stop(): Promise<void> {
    return this.child.stop();
  }

  private register(port: number): void {
    const url = `http://127.0.0.1:${port}/mcp`;
    if (writeProxyMcpEntry(this.options.claudeJsonPath, url)) {
      this.log(`[mcp-proxy] registered in Claude config: ${url}`);
    }
    stripNonProxyMcpEntries(this.options.claudeJsonPath, this.log);
    this.registerCodex(url);
  }

  /** Codex registration is best effort: a bad config.toml never fails the proxy. */
  private registerCodex(url: string): void {
    const path = this.options.codexConfigPath;
    if (!path) return;
    try {
      if (writeCodexConfig(path, url)) {
        this.log(`[mcp-proxy] registered in Codex config: ${url}`);
      }
    } catch (err) {
      this.log(`[mcp-proxy] Codex config not updated: ${errorMessage(err)}`);
    }
  }
}
