/**
 * runtime/boot.integration.test.ts
 *
 * Integration tests for the startup sequence in boot.ts (startAgent).
 * startAgent has no dependency-injection seam: it reads process.env, patches
 * console, binds a health server, registers signal handlers and starts
 * intervals. So each test boots it in a real child `bun` process (isolated
 * HOME/AGENT_HOME in a temp dir) against a local fake admin API, then asserts
 * on the requests the fake saw, the boot log order and the exit behaviour.
 * Isolation contract: no mock.module(), no global overrides in this process.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DEFAULT_ANTHROPIC_MODEL } from "@app-vitals/agent-lib/default-agent-env";
import {
  BUNDLE_ENV_HANDOFF_VAR,
  encodeBundleEnvHandoff,
} from "./bundle-env.ts";
import { encodeIdentityCommand } from "./mcp-proxy-protocol.ts";

// ─── Fixtures ──────────────────────────────────────────────────────────────────

const AGENT_ID = "boot-test-agent";
const API_KEY = "boot-test-key";
const BOOT_TIMEOUT_MS = 30_000;
/** Ceiling for polling waits, roomy enough for a boot under concurrent load. */
const POLL_TIMEOUT_MS = 20_000;
/**
 * Settle window for cases that shut down with nothing in flight. Cases that
 * check what a late event does during shutdown keep the default window.
 */
const IDLE_SETTLE_MS = 100;

const BUNDLE = {
  specialty: "coding",
  env: { BOOT_TEST_SYNCED_VAR: "synced" },
  allowedTools: ["Read", "Bash"],
  plugins: [],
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

type Route = (req: Request) => Response | Promise<Response>;

interface FakeAdmin {
  url: string;
  /** "METHOD /path" in arrival order. */
  requests: string[];
  authHeaders: string[];
  stop(): void;
}

function startFakeAdmin(overrides: Record<string, Route> = {}): FakeAdmin {
  const requests: string[] = [];
  const authHeaders: string[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  const routes: Record<string, Route> = {
    [`GET /agents/${AGENT_ID}/config`]: () => json(BUNDLE),
    [`GET /agents/${AGENT_ID}/crons`]: () => json([]),
    [`POST /agents/${AGENT_ID}/template/reconcile`]: () => json({}),
    [`POST /agents/${AGENT_ID}/crons/reconcile`]: () => json({}),
    ...overrides,
  };
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const key = `${req.method} ${new URL(req.url).pathname}`;
      requests.push(key);
      authHeaders.push(req.headers.get("authorization") ?? "");
      const route = routes[key];
      return route ? route(req) : json({ error: "not found" }, 404);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    authHeaders,
    stop: () => void server.stop(true),
  };
}

/** Ports already given out, so concurrent cases never share one. */
const takenPorts = new Set<number>();

function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = s.port as number;
  s.stop(true);
  if (takenPorts.has(port)) return freePort();
  takenPorts.add(port);
  return port;
}

// ─── Child process harness ─────────────────────────────────────────────────────

/** A case's own temp root and the agents it booted. */
interface CaseContext {
  root: string;
  procs: Array<ReturnType<typeof Bun.spawn>>;
}

const caseContext = new AsyncLocalStorage<CaseContext>();

function currentCase(): CaseContext {
  const context = caseContext.getStore();
  if (!context) throw new Error("not inside bootIt() or serialIt()");
  return context;
}

const tmpRoot = () => currentCase().root;

/** Runs `body` with its own temp root; kills its agents and removes the root. */
async function inOwnRoot(body: () => Promise<void>): Promise<void> {
  const context: CaseContext = {
    root: `/tmp/test-boot-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    procs: [],
  };
  mkdirSync(join(context.root, "home"), { recursive: true });
  try {
    await caseContext.run(context, body);
  } finally {
    for (const proc of context.procs) proc.kill("SIGKILL");
    await Promise.all(context.procs.map((proc) => proc.exited));
    rmSync(context.root, { recursive: true, force: true });
  }
}

/** How many concurrent cases run at once; each boots at least one process. */
const MAX_CONCURRENT_CASES = 4;
/** Bun's timeout also counts the wait for a slot, so it gets this much extra. */
const QUEUE_ALLOWANCE_MS = 240_000;
let freeSlots = MAX_CONCURRENT_CASES;
const slotWaiters: Array<() => void> = [];

/** A case that runs concurrently; `timeoutMs` starts once it has a slot. */
function bootIt(
  name: string,
  body: () => Promise<void>,
  timeoutMs: number,
): void {
  it.concurrent(
    name,
    async () => {
      if (freeSlots > 0) freeSlots--;
      else await new Promise<void>((resolve) => slotWaiters.push(resolve));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await inOwnRoot(() =>
          Promise.race([
            body(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`case timed out after ${timeoutMs}ms`)),
                timeoutMs,
              );
            }),
          ]),
        );
      } finally {
        clearTimeout(timer);
        const next = slotWaiters.shift();
        if (next) next();
        else freeSlots++;
      }
    },
    timeoutMs + QUEUE_ALLOWANCE_MS,
  );
}

/** A case that runs on its own, for one that other load could break. */
function serialIt(
  name: string,
  body: () => Promise<void>,
  timeoutMs: number,
): void {
  it(name, () => inOwnRoot(body), timeoutMs);
}

interface Booted {
  proc: ReturnType<typeof Bun.spawn>;
  healthPort: number;
  /** Combined stdout+stderr captured so far. */
  output(): string;
  /** Resolves once `needle` appears in the output; rejects on early exit/timeout. */
  waitFor(needle: string): Promise<void>;
  exited: Promise<number>;
}

interface BootOptions {
  /**
   * Shortens the 60s sync intervals inside the child (config sync and cron
   * sync both use 60_000) so a test can observe later config-sync ticks.
   */
  syncIntervalMs?: number;
  /** Injects fake plugin managers that log each factory call to plugin-mgr.log. */
  fakePluginManagers?: boolean;
  /** Asks the main runner for a new run shortly after SIGTERM arrives. */
  runOnSigterm?: boolean;
  /**
   * Captures an error before the first config sync and one on every sync, from
   * a forked isolation scope (as a request handler would).
   */
  captureErrors?: boolean;
  /** Logs each line written to a hardened child to child-stdin.log. */
  recordChildStdin?: boolean;
  /** Gives the driver's extension a recovery source with one item. */
  recoverySource?: boolean;
  /** Shortens the shutdown drain's settle window. */
  shutdownSettleMs?: number;
}

/** Vars the bundle-env removal tests record on every config-sync tick. */
const WATCHED_VARS = [
  "BOOT_TEST_REMOVED_VAR",
  "BOOT_TEST_SHADOWED_VAR",
  "GH_TOKEN",
  "CARGO_HOME",
  BUNDLE_ENV_HANDOFF_VAR,
];

type WatchedTick = Record<string, string | null>;

/** The first `count` recorded ticks of the watched vars. */
async function watchedTicks(count: number): Promise<WatchedTick[]> {
  const logPath = join(tmpRoot(), "bundle-env.log");
  const read = () =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8").split("\n").filter(Boolean)
      : [];
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (read().length < count && Date.now() < deadline) {
    await Bun.sleep(50);
  }
  return read().map((line) => JSON.parse(line) as WatchedTick);
}

/**
 * A stub `claude` CLI, so no boot here runs a real one that happens to be on
 * PATH. It answers `--version`, accepts plugin commands and fails anything else.
 */
function stubClaudeDir(): string {
  const stubBin = join(tmpRoot(), "stub-claude-bin");
  mkdirSync(stubBin, { recursive: true });
  const stub = join(stubBin, "claude");
  writeFileSync(
    stub,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
if [ "$1" = "plugin" ]; then exit 0; fi
exit 1
`,
  );
  chmodSync(stub, 0o755);
  return stubBin;
}

function bootAgent(
  env: Record<string, string>,
  options: BootOptions = {},
): Booted {
  // runtime-env.log records SHIPWRIGHT_AGENT_RUNTIME per tick; when it is
  // codex the extension also calls the main runner (ctx.runner) once.
  // The driver is the equivalent of the repo's index.ts, plus one extension
  // that records onConfigSync calls so we can see the extension seam fire.
  // onConfigSync runs after syncConfig() applied the env, so it also records
  // the synced SLACK_BOT_TOKEN (slack-env.log) and GROQ_API_KEY
  // (voice-env.log) to observe the real merge on every tick, and the
  // SHIPWRIGHT_AGENT_API_KEY a model child would get (tools-token-env.log).
  // bundle-env.log records the vars the removal tests watch, per tick.
  const driver = join(tmpRoot(), "driver.ts");
  const bootPath = join(import.meta.dir, "boot.ts");
  const childEnvPath = join(import.meta.dir, "..", "lib", "child-env.ts");
  const claudePath = join(import.meta.dir, "claude.ts");
  // The interval override lives in the child only; this process is untouched.
  const intervalPatch =
    options.syncIntervalMs === undefined
      ? ""
      : `const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) =>
  realSetInterval(fn, ms === 60_000 ? ${options.syncIntervalMs} : ms, ...rest)) as typeof setInterval;
`;
  // The real children still run; only the writes to their stdin are copied.
  const spawnPatch = options.recordChildStdin
    ? `const realSpawn = Bun.spawn;
Bun.spawn = ((cmd: string[], ...rest: unknown[]) => {
  const proc = (realSpawn as Function)(cmd, ...rest);
  const child = /(credential-broker|mcp-proxy)-main\\.ts$/.exec(cmd?.[1] ?? "")?.[1];
  if (!child) return proc;
  const { pid, stdin, stdout, stderr, exited } = proc;
  const write = (data: string) => {
    appendFileSync(${JSON.stringify(join(tmpRoot(), "child-stdin.log"))}, child + " " + data);
    return stdin.write(data);
  };
  return {
    pid, stdout, stderr, exited, kill: () => proc.kill(),
    stdin: { write, flush: () => stdin.flush(), end: () => stdin.end() },
  };
}) as unknown as typeof Bun.spawn;
`
    : "";
  const fakeMgrPatch = options.fakePluginManagers
    ? `const pluginManagerFactory = (runtime: string) => {
  appendFileSync(${JSON.stringify(join(tmpRoot(), "plugin-mgr.log"))}, "MGR=" + runtime + "\\n");
  const ok = async () => ({ verb: "fake", target: "", exitCode: 0, stdout: "" });
  return {
    runtime, stateDir: ${JSON.stringify(join(tmpRoot(), "plugin-state"))},
    ledgerFilename: "ledger." + runtime + ".json",
    marketplaceManifestPath: (d: string) => d + "/marketplace.json",
    addMarketplace: ok, removeMarketplace: ok, updateMarketplace: ok,
    installPlugin: ok, uninstallPlugin: ok, updatePlugin: ok,
    readMarketplaceRegistry: () => ({}), readInstalledState: () => undefined,
    readMarketplacePluginVersion: () => undefined, childEnv: () => ({}),
  };
};
`
    : "";
  // The delay lets boot's own SIGTERM handler run first.
  const lateRunPatch = options.runOnSigterm
    ? `process.on("SIGTERM", () => setTimeout(() => {
      console.log("[boot-test] late run requested");
      void ctx.runner("late").then(() => console.log("[boot-test] late run settled"));
    }, 200));
    `
    : "";
  const sentryImport = options.captureErrors
    ? `import * as Sentry from ${JSON.stringify(Bun.resolveSync("@sentry/bun", import.meta.dir))};
let syncs = 0;
`
    : "";
  const captureBefore = options.captureErrors
    ? `Sentry.captureException(new Error("boot-test before config"));
    `
    : "";
  const captureAfter = options.captureErrors
    ? `syncs += 1;
      Sentry.withIsolationScope(() => Sentry.captureException(new Error("boot-test after sync " + syncs)));
      `
    : "";
  const recoverySources = options.recoverySource
    ? `recoverySources: [{
      name: "boot-test",
      interrupted: async () => [{ id: "item-1", attempt: 1 }],
      resume: async () => "finished" as const,
    }],
    `
    : "";
  const startOptions = [
    options.fakePluginManagers ? "pluginManagerFactory" : "",
    options.shutdownSettleMs === undefined
      ? ""
      : `shutdownSettleMs: ${options.shutdownSettleMs}`,
  ].filter(Boolean);
  writeFileSync(
    driver,
    `${sentryImport}import { appendFileSync } from "node:fs";
import { buildChildEnv, setChildEnvBrokerRouting } from ${JSON.stringify(childEnvPath)};
import { startAgent } from ${JSON.stringify(bootPath)};
import { liveClaudeConfig } from ${JSON.stringify(claudePath)};
${intervalPatch}${spawnPatch}${fakeMgrPatch}console.log("[boot-test] startAgent called at " + Date.now());
await startAgent([
  (ctx) => {
    ${lateRunPatch}${captureBefore}return {
    ${recoverySources}onConfigSync: (bundle: { specialty: string }) => {
      ${captureAfter}appendFileSync(${JSON.stringify(join(tmpRoot(), "ext.log"))}, "onConfigSync:" + bundle.specialty + "\\n");
      appendFileSync(${JSON.stringify(join(tmpRoot(), "runtime-env.log"))}, "RUNTIME=" + (process.env.SHIPWRIGHT_AGENT_RUNTIME ?? "") + "\\n");
      // Probe the main runner only when codex is selected (claude would spawn).
      if (process.env.SHIPWRIGHT_AGENT_RUNTIME === "codex") {
        ctx.runner("probe").then(
          (r: { result: string }) => console.log("[boot-test] main runner result: " + r.result),
          (err: Error) => console.error("[boot-test] main runner failed: " + err.message),
        );
      }
      appendFileSync(${JSON.stringify(join(tmpRoot(), "slack-env.log"))}, "SLACK_BOT_TOKEN=" + (process.env.SLACK_BOT_TOKEN ?? "") + "\\n");
      appendFileSync(${JSON.stringify(join(tmpRoot(), "voice-env.log"))}, "GROQ_API_KEY=" + (process.env.GROQ_API_KEY ?? "") + "\\n");
      appendFileSync(${JSON.stringify(join(tmpRoot(), "admin-token-env.log"))}, "TOKEN=" + (process.env.SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN ?? "") + "\\n");
      appendFileSync(${JSON.stringify(join(tmpRoot(), "tools-token-env.log"))}, "CHILD_AGENT_KEY=" + (buildChildEnv({ ...process.env }).SHIPWRIGHT_AGENT_API_KEY ?? "") + "\\n");
      // A child env with two made-up credential routes installed (the fake
      // admin has none, so boot's own broker sync leaves routing empty).
      setChildEnvBrokerRouting({
        baseUrl: "http://broker.test",
        routes: ["widget", "gadget"].map((name) => ({
          name,
          upstream: "https://api.example.com",
          tokenVar: null,
          urlEnvVar: name.toUpperCase() + "_URL",
          tokenEnvVar: name.toUpperCase() + "_TOKEN",
        })),
      });
      const routedEnv = buildChildEnv({ ...process.env });
      setChildEnvBrokerRouting(null);
      appendFileSync(${JSON.stringify(join(tmpRoot(), "route-env.log"))}, JSON.stringify(Object.fromEntries(["WIDGET_URL", "WIDGET_TOKEN", "GADGET_URL", "GADGET_TOKEN"].map((k) => [k, routedEnv[k] ?? null]))) + "\\n");
      appendFileSync(${JSON.stringify(join(tmpRoot(), "gh-env.log"))}, "ENV=" + (process.env.GH_TOKEN ?? "") + " CHILD=" + (buildChildEnv({ ...process.env }).GH_TOKEN ?? "") + "\\n");
      appendFileSync(${JSON.stringify(join(tmpRoot(), "bundle-env.log"))}, JSON.stringify(Object.fromEntries(${JSON.stringify(WATCHED_VARS)}.map((k) => [k, process.env[k] ?? null]).concat([["liveModel", liveClaudeConfig.model]]))) + "\\n");
    },
    };
  },
], { ${startOptions.join(", ")} });
`,
  );

  const healthPort = freePort();
  const cleanEnv: Record<string, string> = {};
  for (const k of ["PATH", "TMPDIR", "LANG"]) {
    const v = process.env[k];
    if (v) cleanEnv[k] = v;
  }
  const proc = Bun.spawn(["bun", driver], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...cleanEnv,
      HOME: join(tmpRoot(), "home"),
      AGENT_HOME: join(tmpRoot(), "agent-home"),
      SHIPWRIGHT_HEALTH_PORT: String(healthPort),
      // The default is one fixed port, which concurrent boots would fight over.
      SHIPWRIGHT_CREDENTIAL_BROKER_PORT: String(freePort()),
      SHIPWRIGHT_PR_STATE_RECONCILER_INTERVAL_MS: "3600000",
      ...env,
      PATH: `${stubClaudeDir()}:${env.PATH ?? cleanEnv.PATH ?? ""}`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  currentCase().procs.push(proc);

  let buf = "";
  const waiters: Array<{ needle: string; resolve: () => void }> = [];
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      buf += decoder.decode(chunk);
      for (const w of [...waiters]) {
        if (buf.includes(w.needle)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve();
        }
      }
    }
  };
  void pump(proc.stdout as ReadableStream<Uint8Array>);
  void pump(proc.stderr as ReadableStream<Uint8Array>);

  const exited = proc.exited as Promise<number>;
  return {
    proc,
    healthPort,
    output: () => buf,
    exited,
    waitFor: (needle) =>
      new Promise<void>((resolve, reject) => {
        if (buf.includes(needle)) return resolve();
        const timer = setTimeout(
          () => reject(new Error(`timed out waiting for "${needle}"\n${buf}`)),
          BOOT_TIMEOUT_MS - 2_000,
        );
        waiters.push({
          needle,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
        void exited.then((code) =>
          reject(new Error(`exited ${code} before "${needle}"\n${buf}`)),
        );
      }),
  };
}

/** The server's env as the entrypoint leaves it after applying `bundle`. */
function entrypointEnv(
  deployment: Record<string, string>,
  bundle: Record<string, string>,
): Record<string, string> {
  const after = { ...deployment, ...bundle };
  return {
    ...after,
    [BUNDLE_ENV_HANDOFF_VAR]: encodeBundleEnvHandoff({
      before: deployment,
      bundleEnv: bundle,
      after,
    }),
  };
}

/** Index of `needle` in the boot output; fails the test if absent. */
function at(output: string, needle: string): number {
  const i = output.indexOf(needle);
  expect(i, `missing "${needle}" in:\n${output}`).toBeGreaterThanOrEqual(0);
  return i;
}

async function shutdownAndWait(
  b: Booted,
  signal: "SIGTERM" | "SIGINT" = "SIGTERM",
) {
  // Signal handlers register at the end of startAgent; wait for them.
  await b.waitFor("[agent] ready");
  b.proc.kill(signal);
  return await b.exited;
}

async function waitForRequest(admin: FakeAdmin, request: string) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (!admin.requests.includes(request) && Date.now() < deadline) {
    await Bun.sleep(50);
  }
}

const adminEnv = (admin: FakeAdmin): Record<string, string> => ({
  SHIPWRIGHT_API_URL: admin.url,
  SHIPWRIGHT_AGENT_API_KEY: API_KEY,
  SHIPWRIGHT_AGENT_ID: AGENT_ID,
});

/**
 * Writes a stub `codex` CLI into tmpRoot() and returns a PATH that finds it
 * first. It answers `--version`, logs each run's argv to codex-argv.log, drains
 * the stdin prompt and prints one `--json` turn whose reply is STUB_CODEX_TEXT.
 */
const STUB_CODEX_TEXT = "reply from stub codex";
function stubCodexPath(): string {
  const stubBin = join(tmpRoot(), "stub-codex-bin");
  mkdirSync(stubBin, { recursive: true });
  const stub = join(stubBin, "codex");
  const lines = [
    { type: "thread.started", thread_id: "stub-thread-1" },
    {
      type: "item.completed",
      item: { id: "i0", type: "agent_message", text: STUB_CODEX_TEXT },
    },
    { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
  ]
    .map((l) => `echo '${JSON.stringify(l)}'`)
    .join("\n");
  writeFileSync(
    stub,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 9.9.9"; exit 0; fi
echo "$*" >> ${JSON.stringify(join(tmpRoot(), "codex-argv.log"))}
cat > /dev/null
${lines}
`,
  );
  chmodSync(stub, 0o755);
  return `${stubBin}:${process.env.PATH ?? ""}`;
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe("startAgent — agent name and account on error reports", () => {
  bootIt(
    "tags errors after config loads, follows a change and a removal",
    async () => {
      const events: Array<{ message: string; tags: Record<string, string> }> =
        [];
      const ingest = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          for (const line of (await req.text()).split("\n")) {
            if (!line.includes('"exception"')) continue;
            const event = JSON.parse(line);
            events.push({
              message: event.exception.values[0].value,
              tags: event.tags,
            });
          }
          return Response.json({ id: "x" });
        },
      });
      let fetches = 0;
      const identities = [
        { agentName: "Boot Agent", accountId: "acct-boot" },
        { agentName: "Renamed Agent", accountId: "acct-boot" },
        {},
      ];
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          Response.json({
            ...BUNDLE,
            ...identities[Math.min(fetches++, identities.length - 1)],
          }),
      });
      const b = bootAgent(
        {
          ...adminEnv(admin),
          NODE_ENV: "production",
          SENTRY_DSN: `http://pubkey@127.0.0.1:${ingest.port}/1`,
        },
        { syncIntervalMs: 300, captureErrors: true },
      );
      const find = (message: string) =>
        events.find((e) => e.message === message);
      try {
        const deadline = Date.now() + BOOT_TIMEOUT_MS - 5_000;
        while (!find("boot-test after sync 3") && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        const before = find("boot-test before config")?.tags;
        expect(before?.agent_id).toBe(AGENT_ID);
        expect(before).not.toHaveProperty("agent_name");
        expect(before).not.toHaveProperty("account_id");
        expect(find("boot-test after sync 1")?.tags).toMatchObject({
          agent_id: AGENT_ID,
          agent_name: "Boot Agent",
          account_id: "acct-boot",
        });
        expect(find("boot-test after sync 2")?.tags.agent_name).toBe(
          "Renamed Agent",
        );
        const removed = find("boot-test after sync 3")?.tags;
        expect(removed?.agent_id).toBe(AGENT_ID);
        expect(removed).not.toHaveProperty("agent_name");
        expect(removed).not.toHaveProperty("account_id");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
        void ingest.stop(true);
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

describe("startAgent — agent name and account for the hardened children", () => {
  bootIt(
    "hands both children the redacted identity and sends them a later change",
    async () => {
      // The children don't hold the runtime's secrets, so only the runtime can
      // redact one that shows up in the name.
      const secret = "made-up-client-secret";
      let identity = { agentName: `Boot ${secret}`, accountId: "acct-boot" };
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          Response.json({ ...BUNDLE, ...identity }),
        [`GET /agents/${AGENT_ID}/credential-routes`]: () =>
          Response.json({
            routes: [{ name: "http", kind: "http", enabled: true }],
          }),
      });
      const b = bootAgent(
        {
          ...adminEnv(admin),
          SHIPWRIGHT_CREDENTIAL_BROKER_PORT: String(freePort()),
          GOOGLE_CLIENT_SECRET: secret,
        },
        { syncIntervalMs: 300, recordChildStdin: true },
      );
      const children = ["credential-broker", "mcp-proxy"];
      const logPath = join(tmpRoot(), "child-stdin.log");
      const linesFor = (child: string) =>
        (existsSync(logPath) ? readFileSync(logPath, "utf8") : "")
          .split("\n")
          .filter((l) => l.startsWith(`${child} `))
          .map((l) => l.slice(child.length + 1));
      const deadline = Date.now() + BOOT_TIMEOUT_MS - 5_000;
      const waitForAll = async (done: (lines: string[]) => boolean) => {
        while (
          !children.every((c) => done(linesFor(c))) &&
          Date.now() < deadline
        ) {
          await Bun.sleep(50);
        }
      };
      try {
        await waitForAll((lines) => lines.length > 0);
        for (const child of children) {
          expect(JSON.parse(linesFor(child)[0] ?? "{}")).toMatchObject({
            agentName: "Boot [Filtered]",
            accountId: "acct-boot",
          });
        }

        // Renamed only once both handoffs are out, so it can only arrive as an
        // identity line.
        identity = { agentName: `Renamed ${secret}`, accountId: "acct-moved" };
        const renamed = encodeIdentityCommand({
          agentName: "Renamed [Filtered]",
          accountId: "acct-moved",
        });
        await waitForAll((lines) => lines.includes(renamed));
        for (const child of children) {
          expect(linesFor(child)).toContain(renamed);
          expect(linesFor(child).join("\n")).not.toContain(secret);
        }
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

describe("startAgent — startup sequencing (admin wired)", () => {
  bootIt(
    "runs the boot steps in documented order and serves /health",
    async () => {
      const admin = startFakeAdmin();
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[agent] cron sync started");
        const out = b.output();

        // Step 1 -> 2 -> 3 -> 4 -> 5 -> 5b -> 6
        const order = [
          "[agent] agent home initialized",
          "[agent] health server on port",
          "[agent] tool caches pinned to the persistent volume",
          "[agent] mise startup complete",
          "[agent] default plugin install complete",
          "[agent] config sync started (60s interval)",
          "[agent] agent template reconciled",
          "[agent] system crons reconciled",
          "[agent] PR state reconciler started",
          "[agent] cron sync started (60s interval)",
        ].map((n) => at(out, n));
        expect(order).toEqual([...order].sort((x, y) => x - y));

        // Health server is already bound while the agent runs.
        const res = await fetch(`http://127.0.0.1:${b.healthPort}/health`);
        expect(res.status).toBe(200);
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "calls the admin API in order, authenticated, and fires the extension hook after the config fetch",
    async () => {
      const admin = startFakeAdmin();
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[agent] cron sync started");
        const [cfg, tmpl, sys] = [
          `GET /agents/${AGENT_ID}/config`,
          `POST /agents/${AGENT_ID}/template/reconcile`,
          `POST /agents/${AGENT_ID}/crons/reconcile`,
        ].map((r) => admin.requests.indexOf(r));
        expect(cfg).toBeGreaterThanOrEqual(0);
        expect(tmpl).toBeGreaterThan(cfg);
        expect(sys).toBeGreaterThan(tmpl);
        // Cron sync is last (Step 6) and fire-and-forget.
        await waitForRequest(admin, `GET /agents/${AGENT_ID}/crons`);
        expect(admin.requests).toContain(`GET /agents/${AGENT_ID}/crons`);
        expect(
          admin.requests.indexOf(`GET /agents/${AGENT_ID}/crons`),
        ).toBeGreaterThan(sys);
        expect(admin.authHeaders.every((h) => h === `Bearer ${API_KEY}`)).toBe(
          true,
        );

        const ext = readFileSync(join(tmpRoot(), "ext.log"), "utf8");
        expect(ext).toBe("onConfigSync:coding\n");
        // The bundle env was applied before boot finished.
        expect(b.output()).toContain(
          "[config-sync] updated: BOOT_TEST_SYNCED_VAR",
        );
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "config sync lays the runtime-only credential record over the env bundle (a bundle value is ignored)",
    async () => {
      const resolvedAuth: string[] = [];
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          Response.json({
            ...BUNDLE,
            env: { ...BUNDLE.env, SLACK_BOT_TOKEN: "xoxb-bundle" },
          }),
        [`GET /agents/${AGENT_ID}/runtime-credentials/resolved`]: (req) => {
          resolvedAuth.push(req.headers.get("authorization") ?? "");
          return Response.json({
            credentials: { SLACK_BOT_TOKEN: "xoxb-record" },
          });
        },
      });
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[agent] cron sync started");
        expect(admin.requests).toContain(
          `GET /agents/${AGENT_ID}/runtime-credentials/resolved`,
        );
        expect(resolvedAuth).toEqual([`Bearer ${API_KEY}`]);
        const synced = readFileSync(join(tmpRoot(), "slack-env.log"), "utf8");
        expect(synced).toBe("SLACK_BOT_TOKEN=xoxb-record\n");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "the task-store admin token comes from the record only; a bundle value is ignored",
    async () => {
      const cases: Array<[Record<string, string> | null, string]> = [
        [
          { SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "ts-record" },
          "TOKEN=ts-record\n",
        ],
        [null, "TOKEN=\n"],
      ];
      for (const [credentials, expected] of cases) {
        rmSync(join(tmpRoot(), "admin-token-env.log"), { force: true });
        const admin = startFakeAdmin({
          [`GET /agents/${AGENT_ID}/config`]: () =>
            Response.json({
              ...BUNDLE,
              env: {
                ...BUNDLE.env,
                SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "ts-bundle",
              },
            }),
          ...(credentials
            ? {
                [`GET /agents/${AGENT_ID}/runtime-credentials/resolved`]: () =>
                  Response.json({ credentials }),
              }
            : {}),
        });
        const b = bootAgent(adminEnv(admin));
        try {
          await b.waitFor("[agent] cron sync started");
          expect(
            readFileSync(join(tmpRoot(), "admin-token-env.log"), "utf8"),
          ).toBe(expected);
        } finally {
          b.proc.kill("SIGKILL");
          await b.exited;
          admin.stop();
        }
      }
    },
    BOOT_TIMEOUT_MS * 2,
  );

  bootIt(
    "the model child's SHIPWRIGHT_AGENT_API_KEY is the record tools token; a bundle one is ignored",
    async () => {
      const cases: Array<
        [Record<string, string> | null, string | null, string]
      > = [
        // A new agent: record only, nothing in the bundle.
        [
          { SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-record" },
          null,
          "CHILD_AGENT_KEY=tools-record\n",
        ],
        // A migrated agent with a stale bundle copy: the record wins.
        [
          { SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-record" },
          "tools-bundle",
          "CHILD_AGENT_KEY=tools-record\n",
        ],
        // A bundle copy alone is ignored: the child gets no agent key.
        [null, "tools-bundle", "CHILD_AGENT_KEY=\n"],
      ];
      for (const [credentials, bundleValue, expected] of cases) {
        rmSync(join(tmpRoot(), "tools-token-env.log"), { force: true });
        const admin = startFakeAdmin({
          [`GET /agents/${AGENT_ID}/config`]: () =>
            Response.json({
              ...BUNDLE,
              env: {
                ...BUNDLE.env,
                ...(bundleValue
                  ? { SHIPWRIGHT_AGENT_TOOLS_API_KEY: bundleValue }
                  : {}),
              },
            }),
          ...(credentials
            ? {
                [`GET /agents/${AGENT_ID}/runtime-credentials/resolved`]: () =>
                  Response.json({ credentials }),
              }
            : {}),
        });
        const b = bootAgent(adminEnv(admin));
        try {
          await b.waitFor("[agent] cron sync started");
          expect(
            readFileSync(join(tmpRoot(), "tools-token-env.log"), "utf8"),
          ).toBe(expected);
        } finally {
          b.proc.kill("SIGKILL");
          await b.exited;
          admin.stop();
        }
      }
    },
    BOOT_TIMEOUT_MS * 3,
  );

  bootIt(
    "config sync ignores a bundle Slack token when the admin has no record (404)",
    async () => {
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          Response.json({
            ...BUNDLE,
            env: { ...BUNDLE.env, SLACK_BOT_TOKEN: "xoxb-bundle" },
          }),
      });
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[agent] cron sync started");
        expect(admin.requests).toContain(
          `GET /agents/${AGENT_ID}/runtime-credentials/resolved`,
        );
        const synced = readFileSync(join(tmpRoot(), "slack-env.log"), "utf8");
        expect(synced).toBe("SLACK_BOT_TOKEN=\n");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "config sync keeps a voice key the record still supplies after the bundle copy is removed",
    async () => {
      // Migration path: tick 1 serves GROQ_API_KEY in the bundle; from tick 2
      // the bundle omits it and only the runtime credential record has it. The
      // bundle-env sync must look at the merged env, or tick 2 deletes the key.
      let configCalls = 0;
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () => {
          configCalls++;
          return Response.json(
            configCalls === 1
              ? { ...BUNDLE, env: { ...BUNDLE.env, GROQ_API_KEY: "gsk-test" } }
              : BUNDLE,
          );
        },
        [`GET /agents/${AGENT_ID}/runtime-credentials/resolved`]: () =>
          Response.json({ credentials: { GROQ_API_KEY: "gsk-test" } }),
      });
      const b = bootAgent(adminEnv(admin), { syncIntervalMs: 200 });
      const logPath = join(tmpRoot(), "voice-env.log");
      const ticks = () =>
        existsSync(logPath)
          ? readFileSync(logPath, "utf8").split("\n").filter(Boolean)
          : [];
      try {
        await b.waitFor("[agent] config sync started");
        const deadline = Date.now() + POLL_TIMEOUT_MS;
        while (ticks().length < 3 && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        const seen = ticks();
        expect(configCalls).toBeGreaterThanOrEqual(3);
        expect(seen.length).toBeGreaterThanOrEqual(3);
        expect(seen.every((l) => l === "GROQ_API_KEY=gsk-test")).toBe(true);
        expect(b.output()).not.toContain("[config-sync] updated: GROQ_API_KEY");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "config sync reverts a voice key the record supplied and then dropped",
    async () => {
      // The bundle never has GROQ_API_KEY. The record supplies it on tick 1
      // and drops it from tick 2. The bundle-env sync tracks keys from the
      // merged env, so it clears a key only the record supplied.
      let credentialCalls = 0;
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () => Response.json(BUNDLE),
        [`GET /agents/${AGENT_ID}/runtime-credentials/resolved`]: () => {
          credentialCalls++;
          return Response.json({
            credentials:
              credentialCalls === 1 ? { GROQ_API_KEY: "gsk-record" } : {},
          });
        },
      });
      const b = bootAgent(adminEnv(admin), { syncIntervalMs: 200 });
      const logPath = join(tmpRoot(), "voice-env.log");
      const ticks = () =>
        existsSync(logPath)
          ? readFileSync(logPath, "utf8").split("\n").filter(Boolean)
          : [];
      try {
        await b.waitFor("[agent] config sync started");
        const deadline = Date.now() + POLL_TIMEOUT_MS;
        while (ticks().length < 3 && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        const seen = ticks();
        expect(credentialCalls).toBeGreaterThanOrEqual(3);
        expect(seen.length).toBeGreaterThanOrEqual(3);
        expect(seen[0]).toBe("GROQ_API_KEY=gsk-record");
        expect(seen.slice(1).every((l) => l === "GROQ_API_KEY=")).toBe(true);
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "config sync keeps a record value when the record endpoint answers 404 or 503",
    async () => {
      // Tick 1: the record supplies GROQ_API_KEY. Later ticks: the bundle
      // fetch succeeds but the record endpoint answers 503, then 404. The
      // value stays until a 200 omits it.
      let credentialCalls = 0;
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/runtime-credentials/resolved`]: () => {
          credentialCalls++;
          if (credentialCalls === 1) {
            return Response.json({
              credentials: { GROQ_API_KEY: "gsk-record" },
            });
          }
          return Response.json(
            { error: "unavailable" },
            { status: credentialCalls === 2 ? 503 : 404 },
          );
        },
      });
      const b = bootAgent(adminEnv(admin), { syncIntervalMs: 200 });
      const logPath = join(tmpRoot(), "voice-env.log");
      const ticks = () =>
        existsSync(logPath)
          ? readFileSync(logPath, "utf8").split("\n").filter(Boolean)
          : [];
      try {
        await b.waitFor("[agent] config sync started");
        const deadline = Date.now() + POLL_TIMEOUT_MS;
        while (ticks().length < 3 && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        const seen = ticks();
        expect(credentialCalls).toBeGreaterThanOrEqual(3);
        expect(seen.length).toBeGreaterThanOrEqual(3);
        expect(seen.every((l) => l === "GROQ_API_KEY=gsk-record")).toBe(true);
        expect(b.output()).not.toContain("[config-sync] updated: GROQ_API_KEY");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "config sync puts a tool cache default back once the bundle drops its override",
    async () => {
      // The entrypoint applied CARGO_HOME from the bundle, so the server's
      // tool-cache startup keeps it (respectPreset) and the handoff names it
      // with no deployment value. Removing it deletes the var; the removal
      // hook must then pin the default under AGENT_HOME again.
      const applied = { CARGO_HOME: join(tmpRoot(), "custom-cargo") };
      let configCalls = 0;
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () => {
          configCalls++;
          return Response.json(
            configCalls === 1
              ? { ...BUNDLE, env: { ...BUNDLE.env, ...applied } }
              : BUNDLE,
          );
        },
      });
      const b = bootAgent(
        { ...adminEnv(admin), ...entrypointEnv({}, applied) },
        { syncIntervalMs: 200 },
      );
      try {
        const [first, ...rest] = await watchedTicks(3);
        expect(first?.CARGO_HOME).toBe(applied.CARGO_HOME);
        expect(rest.length).toBeGreaterThanOrEqual(2);
        for (const tick of rest) {
          expect(tick.CARGO_HOME).toBe(join(tmpRoot(), "agent-home", "cargo"));
        }
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "config sync removes a var applied at boot once the bundle omits it",
    async () => {
      const applied = {
        ANTHROPIC_MODEL: "boot-test-model",
        BOOT_TEST_REMOVED_VAR: "from-bundle",
      };
      let configCalls = 0;
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () => {
          configCalls++;
          return Response.json(
            configCalls === 1
              ? { ...BUNDLE, env: { ...BUNDLE.env, ...applied } }
              : BUNDLE,
          );
        },
      });
      const b = bootAgent(
        { ...adminEnv(admin), ...entrypointEnv({}, applied) },
        { syncIntervalMs: 200 },
      );
      try {
        const [first, ...rest] = await watchedTicks(3);
        expect(first).toEqual({
          BOOT_TEST_REMOVED_VAR: applied.BOOT_TEST_REMOVED_VAR,
          GH_TOKEN: null,
          BOOT_TEST_SHADOWED_VAR: null,
          CARGO_HOME: join(tmpRoot(), "agent-home", "cargo"),
          [BUNDLE_ENV_HANDOFF_VAR]: null,
          liveModel: applied.ANTHROPIC_MODEL,
        });
        expect(rest.length).toBeGreaterThanOrEqual(2);
        for (const tick of rest) {
          expect(tick.BOOT_TEST_REMOVED_VAR).toBeNull();
          // Not the boot-time snapshot of the removed model.
          expect(tick.liveModel).toBe(DEFAULT_ANTHROPIC_MODEL);
        }
        expect(b.output()).toContain(
          "[config-sync] updated: ANTHROPIC_MODEL, BOOT_TEST_REMOVED_VAR",
        );
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "config sync restores a deployment value the bundle shadowed at boot",
    async () => {
      const applied = { BOOT_TEST_SHADOWED_VAR: "from-bundle" };
      let configCalls = 0;
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () => {
          configCalls++;
          return Response.json(
            configCalls === 1
              ? { ...BUNDLE, env: { ...BUNDLE.env, ...applied } }
              : BUNDLE,
          );
        },
      });
      const b = bootAgent(
        {
          ...adminEnv(admin),
          ...entrypointEnv(
            { BOOT_TEST_SHADOWED_VAR: "from-deployment" },
            applied,
          ),
        },
        { syncIntervalMs: 200 },
      );
      try {
        const [first, ...rest] = await watchedTicks(3);
        expect(first?.BOOT_TEST_SHADOWED_VAR).toBe("from-bundle");
        expect(rest.length).toBeGreaterThanOrEqual(2);
        for (const tick of rest) {
          expect(tick.BOOT_TEST_SHADOWED_VAR).toBe("from-deployment");
        }
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "config sync deletes the runtime selector once the bundle omits it, even when it was set at boot",
    async () => {
      // The entrypoint applies the bundle before spawning the server, so the
      // server starts with codex already in its env and the handoff names it
      // as bundle-applied. Tick 1 serves codex; later ticks omit it. The
      // removal must unset the key, not restore the boot-time codex.
      let configCalls = 0;
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () => {
          configCalls++;
          return Response.json(
            configCalls === 1
              ? {
                  ...BUNDLE,
                  env: { ...BUNDLE.env, SHIPWRIGHT_AGENT_RUNTIME: "codex" },
                }
              : BUNDLE,
          );
        },
      });
      const b = bootAgent(
        {
          ...adminEnv(admin),
          ...entrypointEnv({}, { SHIPWRIGHT_AGENT_RUNTIME: "codex" }),
          CODEX_MODEL: "stub-model",
          PATH: stubCodexPath(),
        },
        { syncIntervalMs: 200 },
      );
      const logPath = join(tmpRoot(), "runtime-env.log");
      const ticks = () =>
        existsSync(logPath)
          ? readFileSync(logPath, "utf8").split("\n").filter(Boolean)
          : [];
      try {
        await b.waitFor("[config-sync] updated: SHIPWRIGHT_AGENT_RUNTIME");
        const deadline = Date.now() + POLL_TIMEOUT_MS;
        while (ticks().length < 3 && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        const seen = ticks();
        expect(seen.length).toBeGreaterThanOrEqual(3);
        expect(seen[0]).toBe("RUNTIME=codex");
        expect(seen.slice(1).every((l) => l === "RUNTIME=")).toBe(true);
        // While codex was selected, the main runner dispatched to the Codex
        // runner registered at boot, which ran the stub CLI with CODEX_MODEL.
        await b.waitFor(`[boot-test] main runner result: ${STUB_CODEX_TEXT}`);
        expect(b.output()).not.toContain("no codex adapter is available");
        const argv = readFileSync(join(tmpRoot(), "codex-argv.log"), "utf8");
        expect(argv).toContain("exec --json");
        expect(argv).toContain("-m stub-model");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "selects the plugin manager by the live runtime and re-syncs once when it flips",
    async () => {
      let configCalls = 0;
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () => {
          configCalls++;
          return Response.json(
            configCalls <= 2
              ? BUNDLE
              : {
                  ...BUNDLE,
                  env: { ...BUNDLE.env, SHIPWRIGHT_AGENT_RUNTIME: "codex" },
                },
          );
        },
      });
      const b = bootAgent(adminEnv(admin), {
        syncIntervalMs: 200,
        fakePluginManagers: true,
      });
      const logPath = join(tmpRoot(), "plugin-mgr.log");
      const lines = () =>
        existsSync(logPath)
          ? readFileSync(logPath, "utf8").split("\n").filter(Boolean)
          : [];
      try {
        const deadline = Date.now() + POLL_TIMEOUT_MS;
        while (!lines().includes("MGR=codex") && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        await Bun.sleep(600); // more unchanged ticks must not re-run the sync
        const seen = lines();
        // boot-time baked install + first gated sync use claude; the flip adds
        // exactly one codex sync despite several later ticks.
        expect(seen[0]).toBe("MGR=claude");
        expect(seen.filter((l) => l === "MGR=claude").length).toBe(2);
        expect(seen.filter((l) => l === "MGR=codex").length).toBe(1);
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  describe("GitHub PAT from the runtime credential record", () => {
    const RECORD_PAT = "it-fake-record-pat-7c1e";
    const BUNDLE_PAT = "it-fake-bundle-pat-2f9a";

    bootIt(
      "ignores a bundle PAT with a warning and keeps a deployment PAT",
      async () => {
        const DEPLOY_PAT = "it-fake-deploy-pat-8a40";
        const admin = startFakeAdmin({
          [`GET /agents/${AGENT_ID}/config`]: () =>
            Response.json({
              ...BUNDLE,
              env: { ...BUNDLE.env, GH_TOKEN: BUNDLE_PAT },
            }),
          [`GET /agents/${AGENT_ID}/credential-routes`]: () =>
            Response.json({ routes: [] }),
        });
        const b = bootAgent(
          { ...adminEnv(admin), GH_TOKEN: DEPLOY_PAT },
          { syncIntervalMs: 200 },
        );
        const logPath = join(tmpRoot(), "gh-env.log");
        const ticks = () =>
          existsSync(logPath)
            ? readFileSync(logPath, "utf8").split("\n").filter(Boolean)
            : [];
        try {
          const deadline = Date.now() + POLL_TIMEOUT_MS;
          while (ticks().length < 3 && Date.now() < deadline) {
            await Bun.sleep(50);
          }
          expect(ticks().length).toBeGreaterThanOrEqual(3);
          expect(ticks().at(-1)).toBe(`ENV=${DEPLOY_PAT} CHILD=${DEPLOY_PAT}`);
          expect(ticks().join("\n")).not.toContain(BUNDLE_PAT);
          expect(b.output()).toContain(
            "[runtime-credentials] ignoring env bundle value(s) with no runtime credential record value: GH_TOKEN.",
          );
          expect(b.output()).not.toContain(BUNDLE_PAT);
          expect(b.output()).not.toContain(DEPLOY_PAT);
        } finally {
          b.proc.kill("SIGKILL");
          await b.exited;
          admin.stop();
        }
      },
      BOOT_TIMEOUT_MS,
    );

    /** Boots with a bundle PAT and a record PAT; returns gh-env.log lines. */
    async function bootWithRecordPat(
      routes: Route,
      ticksWanted: number,
    ): Promise<string[]> {
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          Response.json({
            ...BUNDLE,
            env: { ...BUNDLE.env, GH_TOKEN: BUNDLE_PAT },
          }),
        [`GET /agents/${AGENT_ID}/runtime-credentials/resolved`]: () =>
          Response.json({ credentials: { GH_TOKEN: RECORD_PAT } }),
        [`GET /agents/${AGENT_ID}/credential-routes`]: routes,
      });
      const b = bootAgent(adminEnv(admin), { syncIntervalMs: 200 });
      const logPath = join(tmpRoot(), "gh-env.log");
      const ticks = () =>
        existsSync(logPath)
          ? readFileSync(logPath, "utf8").split("\n").filter(Boolean)
          : [];
      try {
        const deadline = Date.now() + POLL_TIMEOUT_MS;
        while (ticks().length < ticksWanted && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        return ticks();
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    }

    bootIt(
      "keeps the PAT out of the env and sessions while the route state is unknown",
      async () => {
        const lines = await bootWithRecordPat(
          () => new Response("down", { status: 500 }),
          3,
        );
        expect(lines.length).toBeGreaterThanOrEqual(3);
        // Tick 1 runs before the first publish; later ticks have it hidden.
        expect(lines.slice(1)).toEqual(
          lines.slice(1).map(() => "ENV= CHILD=broker-managed"),
        );
        expect(lines.join("\n")).not.toContain(RECORD_PAT);
        expect(lines.join("\n")).not.toContain(BUNDLE_PAT);
      },
      BOOT_TIMEOUT_MS,
    );

    bootIt(
      "keeps the PAT out of the env and sessions for an agent with brokered routes",
      async () => {
        const lines = await bootWithRecordPat(
          () =>
            Response.json({
              routes: [
                { name: "gh", kind: "gh", enabled: true },
                { name: "git", kind: "git", enabled: true },
              ],
            }),
          3,
        );
        expect(lines.length).toBeGreaterThanOrEqual(3);
        expect(lines.slice(1)).toEqual(
          lines.slice(1).map(() => "ENV= CHILD=broker-managed"),
        );
        expect(lines.join("\n")).not.toContain(RECORD_PAT);
        expect(lines.join("\n")).not.toContain(BUNDLE_PAT);
      },
      BOOT_TIMEOUT_MS,
    );

    bootIt(
      "gives sessions the record PAT once the agent is known to have no route",
      async () => {
        const lines = await bootWithRecordPat(
          () => Response.json({ routes: [] }),
          3,
        );
        expect(lines.length).toBeGreaterThanOrEqual(3);
        // The bundle copy is ignored; the record PAT is used.
        expect(lines[0]).toBe("ENV= CHILD=");
        expect(lines.at(-1)).toBe(`ENV=${RECORD_PAT} CHILD=${RECORD_PAT}`);
        expect(lines.join("\n")).not.toContain(BUNDLE_PAT);
      },
      BOOT_TIMEOUT_MS,
    );
  });

  for (const [label, routes] of [
    ["no route", []],
    ["a brokered git route", [{ name: "git", kind: "git", enabled: true }]],
  ] as const) {
    bootIt(
      `with ${label}, the first tick clones repos only after the PAT publish and the broker route sync`,
      async () => {
        const events = join(tmpRoot(), "events.log");
        const stubBin = join(tmpRoot(), "stub-gh-bin");
        mkdirSync(stubBin, { recursive: true });
        const ghStub = join(stubBin, "gh");
        writeFileSync(
          ghStub,
          `#!/bin/sh
if [ "$1" = "repo" ] && [ "$2" = "clone" ]; then
  echo "clone GH_TOKEN=$GH_TOKEN" >> ${JSON.stringify(events)}
fi
exit 1
`,
        );
        chmodSync(ghStub, 0o755);
        const admin = startFakeAdmin({
          [`GET /agents/${AGENT_ID}/config`]: () =>
            Response.json({ ...BUNDLE, repos: ["acme/widget"] }),
          [`GET /agents/${AGENT_ID}/runtime-credentials/resolved`]: () =>
            Response.json({
              credentials: { GH_TOKEN: "it-fake-clone-pat-5d3b" },
            }),
          [`GET /agents/${AGENT_ID}/credential-routes`]: () => {
            writeFileSync(events, "routes\n", { flag: "a" });
            return Response.json({ routes });
          },
        });
        const b = bootAgent({
          ...adminEnv(admin),
          PATH: `${stubBin}:${process.env.PATH ?? ""}`,
        });
        try {
          await b.waitFor("[agent] cron sync started");
          const lines = readFileSync(events, "utf8")
            .split("\n")
            .filter(Boolean);
          const firstClone = lines.findIndex((l) => l.startsWith("clone"));
          expect(firstClone).toBeGreaterThan(lines.indexOf("routes"));
          expect(lines.indexOf("routes")).toBeGreaterThanOrEqual(0);
          // The runtime's own clone gets the record PAT (gh is not routed).
          expect(lines[firstClone]).toBe(
            "clone GH_TOKEN=it-fake-clone-pat-5d3b",
          );
        } finally {
          b.proc.kill("SIGKILL");
          await b.exited;
          admin.stop();
        }
      },
      BOOT_TIMEOUT_MS,
    );
  }

  bootIt(
    "probes both CLIs at boot and /health reports the active runtime's version",
    async () => {
      const stubBin = join(tmpRoot(), "stub-bin");
      mkdirSync(stubBin, { recursive: true });
      const codexStub = join(stubBin, "codex");
      writeFileSync(codexStub, '#!/bin/sh\necho "codex-cli 9.9.9"\n');
      chmodSync(codexStub, 0o755);
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          Response.json({
            ...BUNDLE,
            env: { ...BUNDLE.env, SHIPWRIGHT_AGENT_RUNTIME: "codex" },
          }),
      });
      const b = bootAgent({
        ...adminEnv(admin),
        SHIPWRIGHT_AGENT_RUNTIME: "codex",
        PATH: `${stubBin}:${process.env.PATH ?? ""}`,
      });
      try {
        await b.waitFor("[agent] health server on port");
        expect(b.output()).toContain("[agent] codex cli version: 9.9.9");
        const res = await fetch(`http://127.0.0.1:${b.healthPort}/health`);
        const body = await res.json();
        expect(body.runtime).toBe("codex");
        expect(body.cliVersion).toBe("9.9.9");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "the chat runner dispatches codex to the Codex runner registered at boot, in its own session namespace",
    async () => {
      let replyBody = "";
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          Response.json({
            ...BUNDLE,
            env: { ...BUNDLE.env, SHIPWRIGHT_AGENT_RUNTIME: "codex" },
          }),
        "GET /threads": () =>
          Response.json({ threads: [{ id: "t1" }], total: 1 }),
        "POST /threads/t1/messages/claim": () =>
          Response.json({ id: "m1", threadId: "t1", body: "hello" }),
        "POST /threads/t1/messages/m1/reply": async (req) => {
          replyBody = await req.text();
          return Response.json({});
        },
      });
      const b = bootAgent({
        ...adminEnv(admin),
        SHIPWRIGHT_CHAT_SERVICE_URL: admin.url,
        SHIPWRIGHT_CHAT_SERVICE_TOKEN: "chat-token",
        SHIPWRIGHT_CHAT_POLL_INTERVAL_MS: "200",
        PATH: stubCodexPath(),
      });
      try {
        await waitForRequest(admin, "POST /threads/t1/messages/m1/reply");
        expect(b.output()).not.toContain("no codex adapter is available");
        expect(replyBody).toContain(STUB_CODEX_TEXT);
        // The thread id lands under the codex namespace of chat-sessions.json.
        const chatSessions = JSON.parse(
          readFileSync(
            join(tmpRoot(), "agent-home", "chat-sessions.json"),
            "utf8",
          ),
        ) as Record<string, unknown>;
        expect(Object.keys(chatSessions)).toEqual(["codex:chat:t1"]);
        expect(JSON.stringify(chatSessions)).toContain("stub-thread-1");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "starts the chat poll loop only when both chat service vars are set",
    async () => {
      const admin = startFakeAdmin();
      const b = bootAgent({
        ...adminEnv(admin),
        SHIPWRIGHT_CHAT_SERVICE_URL: "http://127.0.0.1:1",
        SHIPWRIGHT_CHAT_SERVICE_TOKEN: "chat-token",
        SHIPWRIGHT_CHAT_POLL_INTERVAL_MS: "3600000",
      });
      try {
        await b.waitFor("[agent] chat poll loop started (3600000ms interval)");
        const out = b.output();
        expect(at(out, "[agent] cron sync started")).toBeLessThan(
          at(out, "[agent] chat poll loop started"),
        );
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

describe("startAgent — credential route variables", () => {
  bootIt(
    "keeps the bundle's variables and replaces inherited ones, also after the bundle drops a name",
    async () => {
      let fetches = 0;
      const operator = { WIDGET_URL: "https://operator.example.com" };
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          Response.json({ ...BUNDLE, env: fetches++ === 0 ? operator : {} }),
      });
      const pod = {
        WIDGET_URL: "https://image.example.com",
        WIDGET_TOKEN: "made-up-image-value",
        GADGET_URL: "https://image.example.com",
        GADGET_TOKEN: "made-up-image-value",
      };
      const b = bootAgent(
        { ...adminEnv(admin), ...entrypointEnv(pod, operator) },
        { syncIntervalMs: 200 },
      );
      try {
        const logPath = join(tmpRoot(), "route-env.log");
        const read = () =>
          existsSync(logPath)
            ? readFileSync(logPath, "utf8").split("\n").filter(Boolean)
            : [];
        const deadline = Date.now() + POLL_TIMEOUT_MS;
        while (read().length < 2 && Date.now() < deadline) await Bun.sleep(50);
        const [first, second] = read().map((line) => JSON.parse(line));
        const gadget = {
          GADGET_URL: "http://broker.test/gadget",
          GADGET_TOKEN: "broker-managed",
        };
        expect(first).toEqual({
          ...gadget,
          WIDGET_URL: operator.WIDGET_URL,
          WIDGET_TOKEN: pod.WIDGET_TOKEN,
        });
        expect(second).toEqual({
          ...gadget,
          WIDGET_URL: "http://broker.test/widget",
          WIDGET_TOKEN: "broker-managed",
        });
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

describe("startAgent — MCP proxy", () => {
  bootIt(
    "starts the proxy child, which reads the resolved registry with the runtime key, and registers it in ~/.claude.json",
    async () => {
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/mcp-servers/resolved`]: () =>
          new Response(JSON.stringify({ servers: [] }), {
            headers: { "Content-Type": "application/json" },
          }),
      });
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[agent] config sync started");
        const out = b.output();
        expect(at(out, "[mcp-proxy] proxy started")).toBeLessThan(
          at(out, "[agent] config sync started"),
        );

        const resolved = admin.requests.indexOf(
          `GET /agents/${AGENT_ID}/mcp-servers/resolved`,
        );
        expect(resolved).toBeGreaterThanOrEqual(0);
        expect(admin.authHeaders[resolved]).toBe(`Bearer ${API_KEY}`);

        const raw = readFileSync(
          join(tmpRoot(), "home", ".claude.json"),
          "utf8",
        );
        expect(raw).not.toContain(API_KEY);
        const servers = JSON.parse(raw).mcpServers;
        expect(Object.keys(servers)).toEqual(["proxy"]);
        expect(servers.proxy.type).toBe("http");
        expect(servers.proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

describe("startAgent — process hardening", () => {
  serialIt(
    "a failing prctl aborts startup before any config or home setup",
    async () => {
      // Run in a child like every other boot test, so this process never
      // imports boot.ts. The driver injects a failing prctl via the seam.
      const driver = join(tmpRoot(), "harden-driver.ts");
      const bootPath = join(import.meta.dir, "boot.ts");
      writeFileSync(
        driver,
        `import { startAgent } from ${JSON.stringify(bootPath)};
const calls: Array<[number, number]> = [];
try {
  await startAgent([], {
    platform: "linux",
    prctl: (opt: number, arg: number) => {
      calls.push([opt, arg]);
      return -1;
    },
  });
  console.log("RESULT:resolved");
} catch (err) {
  console.log("RESULT:" + JSON.stringify({ calls, message: (err as Error).message }));
}
process.exit(0);
`,
      );
      const r = Bun.spawnSync(["bun", driver], {
        cwd: join(import.meta.dir, ".."),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: join(tmpRoot(), "home"),
          AGENT_HOME: join(tmpRoot(), "agent-home"),
        },
      });
      const out = r.stdout.toString() + r.stderr.toString();
      const line = out.split("\n").find((l) => l.startsWith("RESULT:"));
      expect(line, out).toBeDefined();
      const result = JSON.parse((line ?? "").slice("RESULT:".length));
      expect(result.calls).toEqual([[4, 0]]);
      expect(result.message).toContain("prctl(PR_SET_DUMPABLE, 0) returned -1");
      // Config/home setup never ran: AGENT_HOME was not created.
      expect(existsSync(join(tmpRoot(), "agent-home"))).toBe(false);
      expect(out).not.toContain("[agent] piper voice resolved");
    },
    BOOT_TIMEOUT_MS,
  );
});

describe("startAgent — failure paths are non-fatal", () => {
  bootIt(
    "keeps booting when the config bundle fetch returns 404, and still reconciles",
    async () => {
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          new Response(JSON.stringify({ error: "nope" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
      });
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[agent] cron sync started");
        const out = b.output();
        expect(out).toContain("[config-sync] no config bundle found");
        expect(out).toContain("[agent] config sync started (60s interval)");
        expect(out).toContain("[agent] agent template reconciled");
        // The extension hook is never reached when the fetch fails.
        expect(existsSync(join(tmpRoot(), "ext.log"))).toBe(false);
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "keeps booting when the config bundle fetch returns 500",
    async () => {
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          new Response(JSON.stringify({ error: "boom" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          }),
      });
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[agent] cron sync started");
        const out = b.output();
        expect(out).toContain("[config-sync] failed to fetch config bundle:");
        expect(out).toContain("failed: 500");
        expect(out).toContain("[agent] config sync started (60s interval)");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "a reconcileTemplate failure is logged non-fatally and reconcileSystemCrons still runs",
    async () => {
      const admin = startFakeAdmin({
        [`POST /agents/${AGENT_ID}/template/reconcile`]: () =>
          new Response("{}", { status: 500 }),
      });
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[agent] cron sync started");
        const out = b.output();
        expect(out).toContain("[agent] reconcileTemplate failed (non-fatal):");
        expect(out).not.toContain("[agent] agent template reconciled");
        expect(out).toContain("[agent] system crons reconciled");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "a reconcileSystemCrons failure is logged non-fatally and the cron sync loop still starts",
    async () => {
      const admin = startFakeAdmin({
        [`POST /agents/${AGENT_ID}/crons/reconcile`]: () =>
          new Response("{}", { status: 500 }),
      });
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[agent] cron sync started");
        const out = b.output();
        expect(out).toContain(
          "[agent] reconcileSystemCrons failed (non-fatal):",
        );
        expect(out).toContain("[agent] agent template reconciled");
        expect(out).not.toContain("[agent] system crons reconciled");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "logs a cron-list failure without crashing the process",
    async () => {
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/crons`]: () =>
          new Response("{}", { status: 500 }),
      });
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[cron-sync] failed to fetch cron jobs:");
        const health = await fetch(`http://127.0.0.1:${b.healthPort}/health`);
        expect(health.status).toBe(200);
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

/**
 * A `codex` stub with state that changes mid-run. `plugin list` reports
 * shipwright@shipwright at 1.0.0 until `mode` flips: "count" flips on the 2nd
 * list call, "marker" flips once `plugin add` has run.
 */
function writeStatefulCodexStub(mode: "count" | "marker"): string {
  const stubBin = join(tmpRoot(), "stub-bin");
  mkdirSync(stubBin, { recursive: true });
  const state = join(tmpRoot(), "codex-state");
  mkdirSync(state, { recursive: true });
  const list = (v: string) =>
    `echo '{"installed":[{"pluginId":"shipwright@shipwright","version":"${v}","installedPath":"/tmp/x/${v}"}]}'`;
  const body =
    mode === "count"
      ? `if [ "$1 $2" = "plugin list" ]; then
  echo x >> ${state}/lists
  if [ "$(wc -l < ${state}/lists)" -ge 2 ]; then ${list("2.0.0")}; else ${list("1.0.0")}; fi
  exit 0
fi`
      : `if [ "$1 $2" = "plugin add" ]; then
  touch ${state}/added
  echo '{"name":"shipwright","marketplaceName":"shipwright","version":"2.0.0","installedPath":"/tmp/x/2.0.0"}'
  exit 0
fi
if [ "$1 $2" = "plugin list" ]; then
  if [ -f ${state}/added ]; then ${list("2.0.0")}; else ${list("1.0.0")}; fi
  exit 0
fi`;
  const stub = join(stubBin, "codex");
  writeFileSync(
    stub,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 9.9.9"; exit 0; fi
${body}
echo '{}'
`,
  );
  chmodSync(stub, 0o755);
  return stubBin;
}

describe("startAgent — /health plugin fields after install", () => {
  bootIt(
    "boot reloads the active codex manager so /health reports the post-install version",
    async () => {
      // No admin: only the boot-time install + refresh can populate /health.
      const stubBin = writeStatefulCodexStub("count");
      const b = bootAgent({
        SHIPWRIGHT_AGENT_RUNTIME: "codex",
        PATH: `${stubBin}:${process.env.PATH ?? ""}`,
      });
      try {
        await b.waitFor("[agent] default plugin install complete");
        const res = await fetch(`http://127.0.0.1:${b.healthPort}/health`);
        const body = await res.json();
        expect(body.pluginRuntime).toBe("codex");
        expect(body.plugins).toEqual({ "shipwright@shipwright": "2.0.0" });
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "a config-sync plugin install reloads the active manager before /health reads it",
    async () => {
      const stubBin = writeStatefulCodexStub("marker");
      let calls = 0;
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () => {
          calls++;
          return Response.json({
            ...BUNDLE,
            env: { ...BUNDLE.env, SHIPWRIGHT_AGENT_RUNTIME: "codex" },
            // Only after the first tick, so boot alone never installs it.
            plugins:
              calls > 2
                ? [{ plugin: "shipwright", marketplace: "shipwright" }]
                : [],
          });
        },
      });
      const b = bootAgent(
        {
          ...adminEnv(admin),
          SHIPWRIGHT_AGENT_RUNTIME: "codex",
          PATH: `${stubBin}:${process.env.PATH ?? ""}`,
        },
        { syncIntervalMs: 200 },
      );
      try {
        await b.waitFor("[agent] health server on port");
        let body: Record<string, unknown> = {};
        const deadline = Date.now() + POLL_TIMEOUT_MS;
        while (Date.now() < deadline) {
          const res = await fetch(`http://127.0.0.1:${b.healthPort}/health`);
          body = await res.json();
          if (
            (body.plugins as Record<string, unknown> | undefined)?.[
              "shipwright@shipwright"
            ] === "2.0.0"
          )
            break;
          await Bun.sleep(100);
        }
        expect(body.pluginRuntime).toBe("codex");
        expect(body.plugins).toEqual({ "shipwright@shipwright": "2.0.0" });
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

describe("startAgent — startup recovery", () => {
  const INTERRUPTED_ROUTE = `POST /agents/${AGENT_ID}/cron-runs/interrupted`;
  const recoveryLines = (output: string, start: string) =>
    output
      .split("\n")
      .filter((line) => line.includes(start))
      // Each line has a timestamp in front.
      .map((line) => line.slice(line.indexOf(start)));

  bootIt(
    "marks the runs begun before this process and logs one start line",
    async () => {
      const stateDir = join(tmpRoot(), "agent-home", "workspace", "state");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, "slack-pending.json"),
        JSON.stringify([
          {
            channel: "D1",
            ts: "1.1",
            threadTs: "1.0",
            isDM: true,
            sender: "",
            text: "water the plants",
            recordedAt: Date.now(),
            owner: "earlier-process",
          },
        ]),
      );
      const bodies: Array<{ startedBefore: string }> = [];
      const admin = startFakeAdmin({
        [INTERRUPTED_ROUTE]: async (req) => {
          bodies.push((await req.json()) as { startedBefore: string });
          return Response.json({ runs: [{ id: "run-1" }] });
        },
      });
      const spawnedAt = Date.now();
      const b = bootAgent(adminEnv(admin), {
        shutdownSettleMs: IDLE_SETTLE_MS,
      });
      try {
        expect(await shutdownAndWait(b)).toBe(0);
        expect(recoveryLines(b.output(), "[recovery] event=start")).toEqual([
          "[recovery] event=start interrupted_runs=1 slack_threads=1",
        ]);
        expect(bodies).toHaveLength(1);
        // The process's own start: before boot ran, not when the call was made.
        const startedBefore = Date.parse(bodies[0].startedBefore);
        const calledAt = Number(
          b.output().match(/startAgent called at (\d+)/)?.[1],
        );
        expect(startedBefore).toBeLessThan(calledAt);
        // Some slack: uptime and the wall clock are read separately.
        expect(startedBefore).toBeGreaterThan(spawnedAt - 1_000);
      } finally {
        b.proc.kill("SIGKILL");
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "reaches ready while the interrupted-runs call is still unanswered",
    async () => {
      const admin = startFakeAdmin({
        [INTERRUPTED_ROUTE]: () => new Promise<Response>(() => {}),
      });
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[agent] ready");
        expect(admin.requests).toContain(INTERRUPTED_ROUTE);
        // The start line waits for the call, so boot did not wait for the line.
        const beforeReady = b.output().split("[agent] ready")[0];
        expect(beforeReady).not.toContain("[recovery] event=");
      } finally {
        // Not SIGTERM: shutdown would wait for the call's time limit.
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "recovers the extension's interrupted work once",
    async () => {
      const admin = startFakeAdmin();
      const b = bootAgent(adminEnv(admin), {
        recoverySource: true,
        shutdownSettleMs: IDLE_SETTLE_MS,
      });
      const finished =
        "[recovery] source=boot-test item=item-1 attempt=1 result=finished";
      try {
        await b.waitFor(finished);
        expect(await shutdownAndWait(b)).toBe(0);
        expect(recoveryLines(b.output(), finished)).toEqual([finished]);
      } finally {
        b.proc.kill("SIGKILL");
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

describe("startAgent — offline / unwired boot", () => {
  bootIt(
    "without admin credentials skips config sync, reconcile and cron sync, and runs Slack-less",
    async () => {
      const b = bootAgent({});
      try {
        await b.waitFor("[agent] Slack credentials absent");
        const out = b.output();
        expect(out).toContain("[agent] default plugin install complete");
        expect(out).not.toContain("config sync started");
        expect(out).not.toContain("reconciled");
        expect(out).not.toContain("cron sync started");
        expect(out).not.toContain("PR state reconciler started");
        expect(out).toContain("Offline mode");
        expect(at(out, "[agent] default plugin install complete")).toBeLessThan(
          at(out, "[agent] Slack credentials absent"),
        );
        const res = await fetch(`http://127.0.0.1:${b.healthPort}/health`);
        expect(res.status).toBe(200);
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "initialises the agent home directory before anything else",
    async () => {
      const b = bootAgent({});
      try {
        await b.waitFor("[agent] health server on port");
        expect(existsSync(join(tmpRoot(), "agent-home"))).toBe(true);
        expect(existsSync(join(tmpRoot(), "agent-home", "workspace"))).toBe(
          true,
        );
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

describe("startAgent — scheduled jobs on the real node-cron", () => {
  bootIt(
    "records runs of a job that comes due and none of a job that does not",
    async () => {
      // Midnight on the 1st, about six months away whenever the test runs.
      const farMonth = ((new Date().getMonth() + 6) % 12) + 1;
      const job = (id: string, schedule: string) => ({
        id,
        name: id,
        enabled: true,
        parentCronId: null,
        schedule,
        prompt: "hello",
        channel: null,
        user: null,
        silent: true,
        preCheck: null,
      });
      const completed: string[] = [];
      const runRoutes = (id: string): Record<string, Route> => ({
        [`POST /agents/${AGENT_ID}/crons/${id}/runs`]: () =>
          Response.json({ run: { id: "r" } }),
        [`PATCH /agents/${AGENT_ID}/crons/${id}/runs/r`]: async (req) => {
          const { outcome } = (await req.json()) as { outcome?: string };
          if (outcome === "completed") completed.push(id);
          return Response.json({});
        },
      });
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/crons`]: () =>
          Response.json([
            job("not-due", `0 0 1 ${farMonth} *`),
            job("due", "* * * * * *"),
          ]),
        ...runRoutes("not-due"),
        ...runRoutes("due"),
      });
      const b = bootAgent({
        ...adminEnv(admin),
        PATH: stubCodexPath(),
        SHIPWRIGHT_AGENT_RUNTIME: "codex",
      });
      try {
        await b.waitFor("[cron-sync] scheduled due");
        // Two runs, so the schedule repeats. "not-due" is scheduled first: if
        // expressions were ignored, it would have fired by then too.
        const deadline = Date.now() + POLL_TIMEOUT_MS;
        const dueRuns = () => completed.filter((id) => id === "due").length;
        while (dueRuns() < 2 && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        expect(dueRuns(), b.output()).toBeGreaterThanOrEqual(2);
        expect(b.output()).toContain("[cron-sync] scheduled not-due");
        expect(b.output()).not.toContain("[cron] firing job not-due");
        expect(admin.requests).not.toContain(
          `POST /agents/${AGENT_ID}/crons/not-due/runs`,
        );
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

describe("startAgent — graceful shutdown (Step 8)", () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    bootIt(
      `exits 0 after logging the ordered shutdown sequence on ${signal}`,
      async () => {
        const b = bootAgent({}, { shutdownSettleMs: IDLE_SETTLE_MS });
        await b.waitFor("[agent] Slack credentials absent");
        const code = await shutdownAndWait(b, signal);
        expect(code).toBe(0);
        const out = b.output();
        expect(
          at(out, `received ${signal}, beginning graceful shutdown`),
        ).toBeLessThan(at(out, "[agent] shutdown complete"));
        // Offline mode: no Slack app to stop.
        expect(out).not.toContain("[agent] Slack app stopped");
      },
      BOOT_TIMEOUT_MS,
    );
  }

  serialIt(
    "unschedules cron tasks on shutdown when jobs were scheduled",
    async () => {
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/crons`]: () =>
          new Response(
            JSON.stringify([
              {
                id: "job-1",
                name: "nightly",
                enabled: true,
                parentCronId: null,
                schedule: "0 3 * * *",
                prompt: "hello",
                channel: null,
                user: null,
                silent: false,
                preCheck: null,
              },
            ]),
            { headers: { "Content-Type": "application/json" } },
          ),
      });
      const b = bootAgent(adminEnv(admin), {
        shutdownSettleMs: IDLE_SETTLE_MS,
      });
      try {
        await b.waitFor("[agent] cron sync started");
        // syncCrons is fire-and-forget; wait until it has hit the API.
        await waitForRequest(admin, `GET /agents/${AGENT_ID}/crons`);
        await Bun.sleep(300);
        const code = await shutdownAndWait(b);
        expect(code).toBe(0);
        expect(b.output()).toContain(
          "[agent] cron unscheduled on shutdown: job-1",
        );
      } finally {
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );
});

describe("startAgent — graceful shutdown with work in flight", () => {
  /**
   * A codex stub whose runs (`exec`) stay active until `release` exists. It
   * logs each run it starts to runs.log.
   */
  function slowCodexStub(release: string): string {
    const stubBin = join(tmpRoot(), "slow-codex-bin");
    mkdirSync(stubBin, { recursive: true });
    const stub = join(stubBin, "codex");
    const lines = [
      { type: "thread.started", thread_id: "stub-thread-1" },
      {
        type: "item.completed",
        item: { id: "i0", type: "agent_message", text: STUB_CODEX_TEXT },
      },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
    ]
      .map((l) => `echo '${JSON.stringify(l)}'`)
      .join("\n");
    writeFileSync(
      stub,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 9.9.9"; exit 0; fi
if [ "$1" != "exec" ]; then echo '{}'; exit 0; fi
echo run >> ${JSON.stringify(join(tmpRoot(), "runs.log"))}
cat > /dev/null
while [ ! -f ${JSON.stringify(release)} ] && [ -d ${JSON.stringify(tmpRoot())} ]; do sleep 0.1; done
${lines}
`,
    );
    chmodSync(stub, 0o755);
    return `${stubBin}:${process.env.PATH ?? ""}`;
  }

  async function waitUntil(done: () => boolean) {
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    while (!done() && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    expect(done()).toBe(true);
  }

  const runs = () => {
    const path = join(tmpRoot(), "runs.log");
    return existsSync(path)
      ? readFileSync(path, "utf8").split("\n").filter(Boolean)
      : [];
  };

  bootIt(
    "keeps the MCP proxy up until the active run finishes, and starts no new run",
    async () => {
      const release = join(tmpRoot(), "release");
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          Response.json({
            ...BUNDLE,
            env: { ...BUNDLE.env, SHIPWRIGHT_AGENT_RUNTIME: "codex" },
          }),
      });
      const b = bootAgent(
        {
          ...adminEnv(admin),
          CODEX_MODEL: "stub-model",
          PATH: slowCodexStub(release),
        },
        { runOnSigterm: true, shutdownSettleMs: 500 },
      );
      try {
        await b.waitFor("[agent] ready");
        await waitUntil(() => runs().length === 1);
        const port = /\[mcp-proxy\] proxy started on 127\.0\.0\.1:(\d+)/.exec(
          b.output(),
        )?.[1];
        expect(port).toBeDefined();

        b.proc.kill("SIGTERM");
        await b.waitFor("[boot-test] late run requested");
        await b.waitFor("[agent] shutting down: run not started");

        // Well past the settle window: only the active run holds the exit.
        await Bun.sleep(1_500);
        expect(b.proc.exitCode).toBeNull();
        const res = await fetch(`http://127.0.0.1:${port}/mcp`);
        expect(res.status).toBeGreaterThan(0);

        writeFileSync(release, "");
        expect(await b.exited).toBe(0);
        const out = b.output();
        expect(at(out, "[boot-test] main runner result")).toBeLessThan(
          at(out, "[agent] shutdown complete"),
        );
        expect(out).not.toContain("drain limit");
        expect(out).not.toContain("[boot-test] late run settled");
        expect(runs()).toHaveLength(1);
      } finally {
        writeFileSync(release, "");
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "a chat message claimed while shutting down starts no run",
    async () => {
      // Runs finish at once: the boot probe of the main runner must not hold
      // the drain.
      const release = join(tmpRoot(), "release");
      writeFileSync(release, "");
      const claim = Promise.withResolvers<Response>();
      let claims = 0;
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          Response.json({
            ...BUNDLE,
            env: { ...BUNDLE.env, SHIPWRIGHT_AGENT_RUNTIME: "codex" },
          }),
        // The first claim is held until after SIGTERM; later ones find nothing.
        "POST /threads/claim-next": () =>
          claims++ === 0 ? claim.promise : new Response(null, { status: 204 }),
      });
      const b = bootAgent({
        ...adminEnv(admin),
        SHIPWRIGHT_CHAT_SERVICE_URL: admin.url,
        SHIPWRIGHT_CHAT_SERVICE_TOKEN: "chat-token",
        SHIPWRIGHT_CHAT_POLL_INTERVAL_MS: "200",
        CODEX_MODEL: "stub-model",
        PATH: slowCodexStub(release),
      });
      try {
        await b.waitFor("[boot-test] main runner result");
        await waitForRequest(admin, "POST /threads/claim-next");
        const runsBefore = runs().length;
        expect(runsBefore).toBe(1);
        b.proc.kill("SIGTERM");
        await b.waitFor("beginning graceful shutdown");
        claim.resolve(
          Response.json({
            thread: { id: "t1", kind: null },
            message: {
              id: "m1",
              threadId: "t1",
              role: "user",
              body: "hello",
              claimedBy: null,
              claimedAt: null,
              heartbeatAt: null,
              cancelRequestedAt: null,
              repliedAt: null,
              tokens: null,
              costUsd: null,
              attachmentFilename: null,
            },
          }),
        );

        await b.waitFor("[agent] shutting down: run not started");
        expect(await b.exited).toBe(0);
        const out = b.output();
        expect(out).toContain("[agent] shutdown complete");
        expect(out).not.toContain("drain limit");
        // Only the boot probe ran; the claimed message started nothing.
        expect(runs()).toHaveLength(runsBefore);
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "a signal during the first config sync shuts down cleanly and that sync starts nothing",
    async () => {
      const config = Promise.withResolvers<Response>();
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () => config.promise,
      });
      const b = bootAgent(adminEnv(admin));
      try {
        await waitForRequest(admin, `GET /agents/${AGENT_ID}/config`);
        b.proc.kill("SIGTERM");
        await b.waitFor("beginning graceful shutdown");
        config.resolve(Response.json(BUNDLE));

        expect(await b.exited).toBe(0);
        const out = b.output();
        expect(out).toContain("[agent] shutdown complete");
        // The in-flight sync did run on, but (re)started nothing.
        expect(out).toContain("[config-sync] updated: BOOT_TEST_SYNCED_VAR");
        expect(out).not.toContain("[mcp-proxy] proxy started");
        expect(out).not.toContain("config sync started");
        expect(out).not.toContain("cron sync started");
        expect(out).not.toContain("[agent] ready");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "a signal after the config fetch but before the repo clone step clones nothing",
    async () => {
      const events = join(tmpRoot(), "events.log");
      const stubBin = join(tmpRoot(), "stub-gh-bin");
      mkdirSync(stubBin, { recursive: true });
      const ghStub = join(stubBin, "gh");
      writeFileSync(
        ghStub,
        `#!/bin/sh
if [ "$1" = "repo" ] && [ "$2" = "clone" ]; then
  echo clone >> ${JSON.stringify(events)}
fi
exit 1
`,
      );
      chmodSync(ghStub, 0o755);
      // Held open so the first tick is parked in the broker step: the config
      // fetch has succeeded, the clone step has not run yet.
      const routes = Promise.withResolvers<void>();
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/config`]: () =>
          Response.json({ ...BUNDLE, repos: ["acme/widget"] }),
        [`GET /agents/${AGENT_ID}/credential-routes`]: async () => {
          await routes.promise;
          return Response.json({ routes: [] });
        },
      });
      const b = bootAgent({
        ...adminEnv(admin),
        PATH: `${stubBin}:${process.env.PATH ?? ""}`,
      });
      try {
        await waitForRequest(
          admin,
          `GET /agents/${AGENT_ID}/credential-routes`,
        );
        b.proc.kill("SIGTERM");
        await b.waitFor("beginning graceful shutdown");
        routes.resolve();

        expect(await b.exited).toBe(0);
        expect(b.output()).toContain("[agent] shutdown complete");
        expect(existsSync(events)).toBe(false);
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  bootIt(
    "a cron sync in flight at shutdown schedules nothing",
    async () => {
      const crons = Promise.withResolvers<Response>();
      const admin = startFakeAdmin({
        [`GET /agents/${AGENT_ID}/crons`]: () => crons.promise,
      });
      const b = bootAgent(adminEnv(admin));
      try {
        await b.waitFor("[agent] ready");
        await waitForRequest(admin, `GET /agents/${AGENT_ID}/crons`);
        b.proc.kill("SIGTERM");
        await b.waitFor("beginning graceful shutdown");
        crons.resolve(
          Response.json([
            {
              id: "job-1",
              name: "nightly",
              enabled: true,
              parentCronId: null,
              schedule: "0 3 * * *",
              prompt: "hello",
              channel: null,
              user: null,
              silent: false,
              preCheck: null,
            },
          ]),
        );

        expect(await b.exited).toBe(0);
        expect(b.output()).toContain("[agent] shutdown complete");
        expect(b.output()).not.toContain("[cron-sync] scheduled job-1");
      } finally {
        b.proc.kill("SIGKILL");
        await b.exited;
        admin.stop();
      }
    },
    BOOT_TIMEOUT_MS,
  );
});
