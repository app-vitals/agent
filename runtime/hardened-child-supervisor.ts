/**
 * runtime/hardened-child-supervisor.ts
 *
 * Runs a credential-holding helper (the MCP proxy, the credential broker) as
 * a child of the runtime. Shared by McpProxySupervisor and
 * CredentialBrokerSupervisor.
 *
 * - The child gets a minimal allowlisted env and a fixed argv: no credential
 *   is ever in either. It makes itself non-dumpable and says `locked`; the
 *   supervisor re-checks that from outside (/proc/<pid>/environ no longer
 *   ours) and only then writes the handoff line to the child's stdin. A child
 *   that is not locked down is killed, never handed the key.
 * - Once the child reports `ready` with its loopback port, `onReady` runs.
 * - `refresh()` is called from the runtime's config sync (~60s): it sends the
 *   agent name and account, tells the
 *   child to re-fetch its configuration and waits for the acknowledgement,
 *   runs `onReady` again, and restarts a child that died.
 *
 * The child side is hardened-child.ts; the protocol is mcp-proxy-protocol.ts.
 */

import type { AgentIdentity } from "@app-vitals/agent-lib/sentry";
import {
  type ChildEvent,
  encodeIdentityCommand,
  parseChildEvent,
  REFRESH_COMMAND,
  readLines,
} from "./mcp-proxy-protocol.ts";
import { isProcessLockedDown } from "./process-hardening.ts";

// ─── Child env ────────────────────────────────────────────────────────────────

/**
 * Env vars a hardened child may inherit: enough to run bun, spawn stdio
 * backends and reach the network. No credential is ever on this list. The
 * Sentry DSN and environment name are the exception to "nothing sensitive":
 * the DSN is an ingest-only key (it can send events, not read or access
 * anything), so the children can report their own failures.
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
  "SENTRY_DSN",
  "SENTRY_ENVIRONMENT",
] as const;

export function buildHardenedChildEnv(
  parentEnv: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const v = parentEnv[key];
    if (v !== undefined) env[key] = v;
  }
  return env;
}

// ─── Spawning ─────────────────────────────────────────────────────────────────

interface HardenedChildProcessStdin {
  write(data: string): void;
  end(): void;
}

/** The parts of a spawned child the supervisor uses. */
export interface HardenedChildProcess {
  readonly pid: number;
  readonly stdin: HardenedChildProcessStdin;
  readonly stdout: ReadableStream<Uint8Array>;
  /** Present when the child's stderr is piped to the supervisor. */
  readonly stderr?: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): void;
}

export type SpawnHardenedChild = (
  cmd: string[],
  env: Record<string, string>,
  forwardStderr?: boolean,
) => HardenedChildProcess;

function spawnHardenedChild(
  cmd: string[],
  env: Record<string, string>,
  forwardStderr = false,
): HardenedChildProcess {
  const proc = Bun.spawn(cmd, {
    env,
    stdin: "pipe",
    stdout: "pipe",
    // Piped only when the supervisor forwards a filtered view of it;
    // otherwise inherited so the child's own output stays on the console.
    stderr: forwardStderr ? "pipe" : "inherit",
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
    stderr: forwardStderr
      ? (proc.stderr as ReadableStream<Uint8Array>)
      : undefined,
    exited: proc.exited,
    kill: () => proc.kill(),
  };
}

// ─── Supervisor ───────────────────────────────────────────────────────────────

export interface HardenedChildSupervisorOptions {
  /** Error-message prefix, e.g. `mcp-proxy`. */
  label: string;
  /** Log-line subject, e.g. `[mcp-proxy] proxy`. */
  logSubject: string;
  entryScript: string;
  /**
   * The handoff line (with trailing newline). Built only after the child is
   * verified locked down; it may hold secrets.
   */
  handoff: () => string;
  /**
   * The current agent name and account, sent to a running child before each
   * refresh. A (re)started child gets them in its handoff.
   */
  identity?: () => AgentIdentity;
  /** Runs once the child is ready and after each acknowledged refresh. */
  onReady?: (port: number) => void;
  /** Source of the allowlisted child env; defaults to process.env. */
  parentEnv?: Record<string, string | undefined>;
  spawn?: SpawnHardenedChild;
  isLockedDown?: (pid: number) => boolean;
  bunPath?: string;
  /** Bound on start-up and on each refresh acknowledgement. */
  timeoutMs?: number;
  log?: (message: string) => void;
  /**
   * Turns one child stderr line into the line to log, or null to drop it.
   * When set, stderr is piped and only what this returns reaches `log`
   * (rate limited unless it opts out); everything else the child writes is
   * discarded.
   */
  filterStderr?: (line: string) => string | ForwardedStderrLine | null;
  /** Clock for the stderr rate limit; defaults to Date.now. */
  now?: () => number;
}

/** A filtered stderr line, optionally exempt from the rate limit. */
export interface ForwardedStderrLine {
  line: string;
  /** False exempts the line from the per-window cap (e.g. audit records). */
  rateLimited: boolean;
}

/** Longest stderr line read, and most forwarded lines per window. */
const STDERR_MAX_LINE_LENGTH: number = 512;
export const STDERR_MAX_LINES_PER_WINDOW: number = 20;
export const STDERR_WINDOW_MS: number = 10_000;

interface Running {
  child: HardenedChildProcess;
  port: number;
  alive: boolean;
  /** Waiters for the next `refreshed` event, in order; failed on exit. */
  refreshWaiters: Array<(err?: Error) => void>;
}

export class HardenedChildSupervisor {
  private readonly options: HardenedChildSupervisorOptions;
  private readonly log: (message: string) => void;
  private readonly timeoutMs: number;
  private running: Running | null = null;
  private starting: Promise<void> | null = null;
  private stopped = false;

  constructor(options: HardenedChildSupervisorOptions) {
    this.options = options;
    this.log = options.log ?? ((m) => console.log(m));
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** Loopback port of the running child, or null when it is not running. */
  get port(): number | null {
    return this.running?.alive ? this.running.port : null;
  }

  /** Pid of the running child, or null when it is not running. */
  get pid(): number | null {
    return this.running?.alive ? this.running.child.pid : null;
  }

  /** True while a child is running. */
  get isRunning(): boolean {
    return this.running?.alive === true;
  }

  /** Starts the child. Rejects (child killed) on failure. */
  start(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running?.alive) return Promise.resolve();
    this.starting ??= this.spawnChild().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /**
   * One config-sync tick: (re)starts a missing child, or asks a running one
   * to re-fetch its configuration and waits for it, then runs `onReady`.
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
        reject(new Error(`${this.options.label}: refresh timed out`));
      }, this.timeoutMs);
      const done = (err?: Error) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolveRefresh();
      };
      // Registered before the write: the ack may arrive immediately.
      running.refreshWaiters.push(done);
      const identity = this.options.identity?.();
      if (identity) {
        running.child.stdin.write(`${encodeIdentityCommand(identity)}\n`);
      }
      running.child.stdin.write(`${REFRESH_COMMAND}\n`);
    });
    this.options.onReady?.(running.port);
  }

  /** Writes one command line to the running child; false when none is running. */
  send(line: string): boolean {
    const running = this.running;
    if (!running?.alive) return false;
    running.child.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
    return true;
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

  /** Logs the filtered, rate-limited view of the child's stderr. */
  private async forwardStderr(stderr: ReadableStream<Uint8Array>) {
    const filter = this.options.filterStderr;
    if (!filter) return;
    const now = this.options.now ?? Date.now;
    let windowStart = now();
    let forwarded = 0;
    let suppressed = 0;
    const flushSuppressed = () => {
      if (suppressed > 0) {
        this.log(
          `${this.options.logSubject} log lines suppressed (rate limit): ${suppressed}`,
        );
        suppressed = 0;
      }
    };
    try {
      for await (const raw of readLines(stderr, STDERR_MAX_LINE_LENGTH)) {
        const filtered = filter(raw);
        if (filtered === null) continue;
        const line = typeof filtered === "string" ? filtered : filtered.line;
        if (typeof filtered !== "string" && !filtered.rateLimited) {
          this.log(line);
          continue;
        }
        if (now() - windowStart >= STDERR_WINDOW_MS) {
          windowStart = now();
          forwarded = 0;
          flushSuppressed();
        }
        if (forwarded >= STDERR_MAX_LINES_PER_WINDOW) {
          suppressed++;
          continue;
        }
        forwarded++;
        this.log(line);
      }
    } catch {
      // stderr broke: the exit handler reports the child going away.
    }
    flushSuppressed();
  }

  private async spawnChild(): Promise<void> {
    const { label } = this.options;
    const cmd = [
      this.options.bunPath ?? process.execPath,
      this.options.entryScript,
    ];
    const env = buildHardenedChildEnv(this.options.parentEnv ?? process.env);
    const forwardStderr = this.options.filterStderr !== undefined;
    const child = (this.options.spawn ?? spawnHardenedChild)(
      cmd,
      env,
      forwardStderr,
    );
    if (child.stderr) void this.forwardStderr(child.stderr);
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
            `${label}: child is not locked down; refusing to hand over the key`,
          );
          return;
        }
        child.stdin.write(this.options.handoff());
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
      fail(`${label}: child exited (${code}) before it was ready`);
      for (const waiter of running.refreshWaiters.splice(0)) {
        waiter(new Error(`${label}: child exited (${code}) during refresh`));
      }
      if (this.running === running && !this.stopped) {
        this.log(
          `${this.options.logSubject} exited (${code}); restarting on next sync`,
        );
      }
    });

    const timer = setTimeout(
      () => fail(`${label}: child start timed out`),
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
    this.log(`${this.options.logSubject} started on 127.0.0.1:${running.port}`);
    this.options.onReady?.(running.port);
  }
}
