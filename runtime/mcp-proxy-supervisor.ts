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
 * The protocol is in mcp-proxy-protocol.ts.
 */

import {
  lstatSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripNonProxyMcpEntries } from "./mcp-proxy-namespace.ts";
import {
  type ChildEvent,
  encodeHandoff,
  parseChildEvent,
  REFRESH_COMMAND,
  readLines,
} from "./mcp-proxy-protocol.ts";
import { isProcessLockedDown } from "./process-hardening.ts";

/** The single MCP entry name Claude sees; tools are `mcp__proxy__{backend}__{tool}`. */
export const MCP_PROXY_ENTRY_NAME = "proxy";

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
 * Env vars the proxy child may inherit: enough to run bun, spawn stdio
 * backends and reach the network. No credential is ever on this list.
 */
const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "TZ",
  "TMPDIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

export function buildProxyChildEnv(
  parentEnv: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const v = parentEnv[key];
    if (v !== undefined) env[key] = v;
  }
  return env;
}

// ─── Supervisor ───────────────────────────────────────────────────────────────

export interface ProxyChildProcessStdin {
  write(data: string): void;
  end(): void;
}

/** The parts of a spawned child the supervisor uses. */
export interface ProxyChildProcess {
  readonly pid: number;
  readonly stdin: ProxyChildProcessStdin;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): void;
}

export type SpawnProxyChild = (
  cmd: string[],
  env: Record<string, string>,
) => ProxyChildProcess;

const DEFAULT_ENTRY_SCRIPT = fileURLToPath(
  new URL("./mcp-proxy-main.ts", import.meta.url),
);

function defaultSpawn(
  cmd: string[],
  env: Record<string, string>,
): ProxyChildProcess {
  const proc = Bun.spawn(cmd, {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  return {
    pid: proc.pid,
    stdin: {
      write: (data) => {
        proc.stdin.write(data);
        void proc.stdin.flush();
      },
      end: () => {
        void proc.stdin.end();
      },
    },
    stdout: proc.stdout,
    exited: proc.exited,
    kill: () => proc.kill(),
  };
}

export interface McpProxySupervisorOptions {
  apiUrl: string;
  agentId: string;
  /** The runtime-kind key; handed to the child over stdin only. */
  apiKey: string;
  /**
   * The Slack bot token, read when the child starts and handed over stdin
   * with the key (never env or argv). Absent or empty: no Slack backend.
   */
  slackBotToken?: () => string | undefined;
  /** Claude's user config, normally `$HOME/.claude.json`. */
  claudeJsonPath: string;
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

interface Running {
  child: ProxyChildProcess;
  port: number;
  alive: boolean;
  /** Waiters for the next `refreshed` event, in order; failed on exit. */
  refreshWaiters: Array<(err?: Error) => void>;
}

export class McpProxySupervisor {
  private readonly options: McpProxySupervisorOptions;
  private readonly log: (message: string) => void;
  private readonly timeoutMs: number;
  private running: Running | null = null;
  private starting: Promise<void> | null = null;
  private stopped = false;

  constructor(options: McpProxySupervisorOptions) {
    this.options = options;
    this.log = options.log ?? ((m) => console.log(m));
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** Loopback port of the running proxy, or null when it is not running. */
  get port(): number | null {
    return this.running?.alive ? this.running.port : null;
  }

  /** Pid of the running proxy child, or null when it is not running. */
  get pid(): number | null {
    return this.running?.alive ? this.running.child.pid : null;
  }

  /** Starts the child and registers it. Rejects (child killed) on failure. */
  start(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running?.alive) return Promise.resolve();
    this.starting ??= this.spawnChild().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /**
   * One config-sync tick: (re)starts a missing child, asks a running one to
   * re-fetch its registry and waits for it, and re-asserts the
   * ~/.claude.json entry.
   */
  async refresh(): Promise<void> {
    if (this.stopped) return;
    if (!this.running?.alive) {
      await this.start();
      return;
    }
    const running = this.running;
    await new Promise<void>((resolveRefresh, reject) => {
      const timer = setTimeout(() => {
        const i = running.refreshWaiters.indexOf(done);
        if (i >= 0) running.refreshWaiters.splice(i, 1);
        reject(new Error("mcp-proxy: refresh timed out"));
      }, this.timeoutMs);
      const done = (err?: Error) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolveRefresh();
      };
      // Registered before the write: the ack may arrive immediately.
      running.refreshWaiters.push(done);
      running.child.stdin.write(`${REFRESH_COMMAND}\n`);
    });
    this.register(running.port);
  }

  /** Stops the child for good. */
  async stop(): Promise<void> {
    this.stopped = true;
    const running = this.running;
    this.running = null;
    if (!running) return;
    running.alive = false;
    try {
      running.child.stdin.end();
    } catch {}
    running.child.kill();
    await running.child.exited.catch(() => {});
  }

  private register(port: number): void {
    const url = `http://127.0.0.1:${port}/mcp`;
    if (writeProxyMcpEntry(this.options.claudeJsonPath, url)) {
      this.log(`[mcp-proxy] registered in Claude config: ${url}`);
    }
    stripNonProxyMcpEntries(this.options.claudeJsonPath, this.log);
  }

  private async spawnChild(): Promise<void> {
    const cmd = [
      this.options.bunPath ?? process.execPath,
      this.options.entryScript ?? DEFAULT_ENTRY_SCRIPT,
    ];
    const env = buildProxyChildEnv(this.options.parentEnv ?? process.env);
    const child = (this.options.spawn ?? defaultSpawn)(cmd, env);
    const isLockedDown =
      this.options.isLockedDown ?? ((pid: number) => isProcessLockedDown(pid));

    const running: Running = {
      child,
      port: 0,
      alive: true,
      refreshWaiters: [],
    };

    let settle: ((err?: Error) => void) | null = null;
    const ready = new Promise<void>((resolveReady, rejectReady) => {
      settle = (err) => {
        settle = null;
        if (err) rejectReady(err);
        else resolveReady();
      };
    });
    const fail = (message: string) => settle?.(new Error(message));

    const onEvent = (event: ChildEvent) => {
      if (event.type === "locked") {
        if (!settle) return;
        if (!isLockedDown(child.pid)) {
          fail(
            "mcp-proxy: child is not locked down; refusing to hand over the key",
          );
          return;
        }
        child.stdin.write(
          encodeHandoff({
            apiUrl: this.options.apiUrl,
            agentId: this.options.agentId,
            apiKey: this.options.apiKey,
            slackBotToken: this.options.slackBotToken?.() || undefined,
          }),
        );
      } else if (event.type === "ready") {
        running.port = event.port;
        settle?.();
      } else {
        running.refreshWaiters.shift()?.();
      }
    };

    void (async () => {
      try {
        for await (const line of readLines(child.stdout)) {
          const event = parseChildEvent(line);
          if (event) onEvent(event);
        }
      } catch {
        // stdout broke: the exit handler below reports it.
      }
    })();

    void child.exited.then((code) => {
      running.alive = false;
      fail(`mcp-proxy: child exited (${code}) before it was ready`);
      for (const waiter of running.refreshWaiters.splice(0)) {
        waiter(new Error(`mcp-proxy: child exited (${code}) during refresh`));
      }
      if (this.running === running && !this.stopped) {
        this.log(`[mcp-proxy] proxy exited (${code}); restarting on next sync`);
      }
    });

    const timer = setTimeout(
      () => fail("mcp-proxy: child start timed out"),
      this.timeoutMs,
    );
    try {
      await ready;
    } catch (err) {
      running.alive = false;
      child.kill();
      throw err;
    } finally {
      clearTimeout(timer);
    }

    if (this.stopped) {
      running.alive = false;
      child.kill();
      return;
    }
    this.running = running;
    this.log(`[mcp-proxy] proxy started on 127.0.0.1:${running.port}`);
    this.register(running.port);
  }
}
