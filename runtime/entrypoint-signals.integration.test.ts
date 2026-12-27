/**
 * runtime/entrypoint-signals.integration.test.ts
 *
 * Signal handling of the container entrypoint (runtime/entrypoint-main.ts),
 * which runs as PID 1. Spawns the real entrypoint as a subprocess against a
 * fake admin API with PATH shims (the harness pattern of
 * entrypoint-main.smoke.test.ts) and signals only that process: the server
 * child learns of a stop only if the entrypoint forwards it.
 *
 * Nothing real is touched: HOME and AGENT_HOME are temp dirs and every
 * external binary is a shim. The `bun` shim runs either the real index.ts or
 * a small stand-in server.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server, Subprocess } from "bun";

const ENTRYPOINT = join(import.meta.dir, "entrypoint-main.ts");
const AGENT_ID = "agent-signal-1";
const API_KEY = "signal-key";
const TEST_TIMEOUT_MS = 60_000;
const WAIT_TIMEOUT_MS = 30_000;

const CONFIG_BODY = {
  specialty: "coding",
  env: {},
  allowedTools: ["Read"],
  plugins: [],
  marketplaces: [],
  repos: [],
  reviewAuthorAllowlist: [],
  patchAuthorAllowlist: [],
  restrictSlackToMembers: false,
  memberEmails: [],
  autoPostReviews: true,
  allowSelfReview: false,
  minConfidence: 75,
  maxFindings: 5,
  cleanupMergedWorktrees: true,
  cleanupAfterDays: 14,
};

let root: string;
let server: Server<unknown> | undefined;
let proc: Subprocess<"ignore", "pipe", "pipe"> | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "entrypoint-signals-"));
});

afterEach(async () => {
  // The server child outlives a killed entrypoint: kill it by its own pid.
  const pidFile = join(root, "server.pid");
  if (existsSync(pidFile)) {
    try {
      process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL");
    } catch {} // already gone
  }
  proc?.kill("SIGKILL");
  await proc?.exited;
  proc = undefined;
  server?.stop(true);
  server = undefined;
  rmSync(root, { recursive: true, force: true });
});

function startFakeAdmin(onConfig?: () => Promise<Response>): string {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const key = `${req.method} ${new URL(req.url).pathname}`;
      if (key === `GET /agents/${AGENT_ID}/config`) {
        return onConfig ? onConfig() : Response.json(CONFIG_BODY);
      }
      if (key === `GET /agents/${AGENT_ID}/crons`) return Response.json([]);
      if (key.endsWith("/reconcile")) return Response.json({});
      return new Response("not found", { status: 404 });
    },
  });
  return `http://127.0.0.1:${server.port}`;
}

function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = s.port as number;
  s.stop(true);
  return port;
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

interface SpawnedEntrypoint {
  proc: Subprocess<"ignore", "pipe", "pipe">;
  /** Combined stdout+stderr of the entrypoint and the server it spawns. */
  output(): string;
  waitFor(needle: string): Promise<void>;
  /** Exit status, once every process holding the output pipes is gone. */
  exit(): Promise<number>;
}

interface SpawnEntrypointOptions {
  apiUrl: string;
  /** Script run as the "agent server"; absent runs the real index.ts. */
  fakeServer?: string;
}

function spawnEntrypoint(opts: SpawnEntrypointOptions): SpawnedEntrypoint {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["git", "gh", "mise", "claude", "codex"]) {
    writeExecutable(join(bin, name), "#!/bin/sh\nexit 0\n");
  }
  let serverCommand = `"${process.execPath}" "$@"`;
  if (opts.fakeServer !== undefined) {
    const script = join(root, "fake-server.ts");
    writeFileSync(script, opts.fakeServer);
    serverCommand = `"${process.execPath}" "${script}"`;
  }
  writeExecutable(
    join(bin, "bun"),
    `#!/bin/sh\necho $$ > "${join(root, "server.pid")}"\nexec ${serverCommand}\n`,
  );

  const home = join(root, "home");
  mkdirSync(home, { recursive: true });

  const child = Bun.spawn([process.execPath, "run", ENTRYPOINT], {
    cwd: root,
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      AGENT_HOME: join(root, "agent-home"),
      SHIPWRIGHT_AGENT_ID: AGENT_ID,
      SHIPWRIGHT_AGENT_API_KEY: API_KEY,
      SHIPWRIGHT_API_URL: opts.apiUrl,
      SHIPWRIGHT_STARTUP_TIMEOUT_MS: "40000",
      SHIPWRIGHT_HEALTH_PORT: String(freePort()),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc = child;

  let buf = "";
  const listeners = new Set<() => void>();
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      buf += decoder.decode(chunk);
      for (const listener of [...listeners]) listener();
    }
  };
  const drained = Promise.all([pump(child.stdout), pump(child.stderr)]);

  return {
    proc: child,
    output: () => buf,
    waitFor: (needle) =>
      new Promise<void>((resolve, reject) => {
        const settle = (err?: Error) => {
          clearTimeout(timer);
          listeners.delete(check);
          if (err) reject(err);
          else resolve();
        };
        const check = () => {
          if (buf.includes(needle)) settle();
        };
        const timer = setTimeout(
          () => settle(new Error(`timed out waiting for "${needle}"\n${buf}`)),
          WAIT_TIMEOUT_MS,
        );
        listeners.add(check);
        check();
        void drained.then(() =>
          settle(new Error(`output ended before "${needle}"\n${buf}`)),
        );
      }),
    exit: async () => {
      const code = await child.exited;
      await drained;
      return code;
    },
  };
}

/** A server that reports the signal it got and exits with `status`. */
const trappingServer = (signal: string, status: number) => `
process.on("${signal}", () => {
  console.log("fake-server got ${signal}");
  process.exit(${status});
});
setInterval(() => {}, 1_000);
console.log("fake-server ready");
`;

describe("entrypoint-main signal forwarding", () => {
  test(
    "SIGTERM reaches the real agent server, shutdown runs and the exit status is passed on",
    async () => {
      const entry = spawnEntrypoint({ apiUrl: startFakeAdmin() });
      await entry.waitFor("[agent] ready");

      entry.proc.kill("SIGTERM");
      const code = await entry.exit();

      const out = entry.output();
      expect(out).toContain("received SIGTERM, beginning graceful shutdown");
      expect(out).toContain("[agent] shutdown complete");
      expect(code).toBe(0);
      expect(entry.proc.signalCode).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  for (const { signal, status } of [
    { signal: "SIGTERM", status: 42 },
    { signal: "SIGINT", status: 43 },
  ] as const) {
    test(
      `forwards ${signal} and exits with the server's status`,
      async () => {
        const entry = spawnEntrypoint({
          apiUrl: startFakeAdmin(),
          fakeServer: trappingServer(signal, status),
        });
        await entry.waitFor("fake-server ready");

        entry.proc.kill(signal);
        const code = await entry.exit();

        expect(entry.output()).toContain(`fake-server got ${signal}`);
        expect(code).toBe(status);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "passes on 128+signo when the signal kills the server",
    async () => {
      const entry = spawnEntrypoint({
        apiUrl: startFakeAdmin(),
        fakeServer: `setInterval(() => {}, 1_000);
console.log("fake-server ready");
`,
      });
      await entry.waitFor("fake-server ready");

      entry.proc.kill("SIGTERM");

      expect(await entry.exit()).toBe(143);
      expect(entry.proc.signalCode).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  for (const { signal, status } of [
    { signal: "SIGTERM", status: 143 },
    { signal: "SIGINT", status: 130 },
  ] as const) {
    test(
      `${signal} during startup exits ${status} without waiting for the step`,
      async () => {
        const requested = Promise.withResolvers<void>();
        const entry = spawnEntrypoint({
          // The config fetch never answers: startup is stuck in step 2.
          apiUrl: startFakeAdmin(() => {
            requested.resolve();
            return new Promise<Response>(() => {});
          }),
        });
        await requested.promise;

        entry.proc.kill(signal);
        const code = await entry.exit();

        expect(code).toBe(status);
        // Handled, not killed: PID 1 ignores default-disposition signals.
        expect(entry.proc.signalCode).toBeNull();
        // The server was never spawned.
        expect(existsSync(join(root, "server.pid"))).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );
  }
});
