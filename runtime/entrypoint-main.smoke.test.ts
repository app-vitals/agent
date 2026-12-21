/**
 * Boot smoke for the container entrypoint (runtime/entrypoint-main.ts).
 *
 * Spawns the real entrypoint as a subprocess — the same way the Dockerfile
 * ENTRYPOINT does — against a fake admin API (Bun.serve) and PATH shims for
 * every external binary the startup sequence shells out to (git, gh, mise,
 * claude, bun). Every fake appends to one shared log, so the test can assert
 * the real ordering: config fetch → GitHub auth → mise → plugins → server spawn.
 * A failing step must exit non-zero and must not reach the later steps.
 *
 * Nothing real is touched: HOME and AGENT_HOME are temp dirs, and the "agent
 * server" is a `bun` shim that records its argv and exits with a chosen code.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";

const ENTRYPOINT = join(import.meta.dir, "entrypoint-main.ts");
const AGENT_ID = "agent-smoke-1";
const API_KEY = "smoke-key";

let root: string;
let logPath: string;
let server: Server<unknown> | undefined;
let configStatus = 200;

const CONFIG_BODY = {
  specialty: "coding",
  env: { SMOKE_APPLIED: "yes" },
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

function log(line: string): void {
  writeFileSync(logPath, `${line}\n`, { flag: "a" });
}

function readLog(): string[] {
  return readFileSync(logPath, "utf8").split("\n").filter(Boolean);
}

/** Writes an executable shim that logs "<name> <args>" then exits `code`. */
function writeShim(dir: string, name: string, code = 0): void {
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!/bin/sh\necho "${name} $*" >> "${logPath}"\nexit ${code}\n`,
  );
  chmodSync(path, 0o755);
}

function startFakeAdmin(): string {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === `/agents/${AGENT_ID}/config`) {
        log(`config-fetch auth=${req.headers.get("authorization")}`);
        if (configStatus !== 200) {
          return new Response("boom", { status: configStatus });
        }
        return Response.json(CONFIG_BODY);
      }
      log(`unexpected-request ${req.method} ${url.pathname}`);
      return new Response("not found", { status: 404 });
    },
  });
  return `http://127.0.0.1:${server.port}`;
}

async function runEntrypoint(opts: {
  apiUrl?: string;
  serverExitCode?: number;
  extraEnv?: Record<string, string>;
}): Promise<{ exitCode: number; stderr: string }> {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["git", "gh", "mise", "claude"]) writeShim(bin, name);
  // The "agent server": the entrypoint spawns `bun run <index.ts>` and exits
  // with that process's exit code.
  writeShim(bin, "bun", opts.serverExitCode ?? 0);

  const home = join(root, "home");
  const agentHome = join(root, "agent-home");
  mkdirSync(home, { recursive: true });
  // runMiseStartup only shells out to mise (to report) when the workspace declares tools.
  mkdirSync(join(agentHome, "workspace"), { recursive: true });
  writeFileSync(join(agentHome, "workspace", "mise.toml"), "[tools]\n");

  const env: Record<string, string> = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    AGENT_HOME: agentHome,
    SHIPWRIGHT_AGENT_ID: AGENT_ID,
    SHIPWRIGHT_API_KEY: API_KEY,
    SHIPWRIGHT_AGENT_API_KEY: API_KEY,
    SHIPWRIGHT_STARTUP_TIMEOUT_MS: "20000",
    ...(opts.apiUrl ? { SHIPWRIGHT_API_URL: opts.apiUrl } : {}),
    ...opts.extraEnv,
  };

  const proc = Bun.spawn([process.execPath, "run", ENTRYPOINT], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr] = await Promise.all([
    new Response(proc.stderr).text(),
    new Response(proc.stdout).text(),
  ]);
  const exitCode = await proc.exited;
  return { exitCode, stderr };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "entrypoint-smoke-"));
  logPath = join(root, "calls.log");
  writeFileSync(logPath, "");
  configStatus = 200;
});

afterEach(() => {
  server?.stop(true);
  server = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("entrypoint-main boot smoke", () => {
  test("runs the startup steps in order and hands off to the agent server", async () => {
    const apiUrl = startFakeAdmin();

    const { exitCode, stderr } = await runEntrypoint({ apiUrl });

    expect(stderr).not.toContain("FATAL");
    expect(exitCode).toBe(0);

    const calls = readLog();
    const index = (prefix: string) =>
      calls.findIndex((c) => c.startsWith(prefix));

    const fetchIdx = index("config-fetch");
    const gitIdx = index("git config --global safe.directory");
    const miseReportIdx = index("mise ls --missing");
    const serverIdx = index("bun run");

    expect(fetchIdx).toBe(0);
    expect(calls[fetchIdx]).toBe(`config-fetch auth=Bearer ${API_KEY}`);
    expect(gitIdx).toBeGreaterThan(fetchIdx);
    // Startup only reports declared-but-missing tools; it never installs or
    // trusts anything itself (installs happen on first use).
    expect(miseReportIdx).toBeGreaterThan(gitIdx);
    expect(calls.some((c) => c.startsWith("mise install"))).toBe(false);
    expect(calls.some((c) => c.startsWith("mise trust"))).toBe(false);
    // The server spawn is last, and points at the repo-root index.ts.
    expect(serverIdx).toBe(calls.length - 1);
    expect(serverIdx).toBeGreaterThan(miseReportIdx);
    expect(calls[serverIdx]).toBe(
      `bun run ${join(import.meta.dir, "..", "index.ts")}`,
    );
    expect(calls.some((c) => c.startsWith("unexpected-request"))).toBe(false);
    // The production entrypoint wires symlinkDotCodex: ~/.codex -> volume.
    const codexLink = join(root, "home", ".codex");
    expect(lstatSync(codexLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(codexLink)).toBe(join(root, "agent-home", "dot-codex"));
    // The existing mise.toml on the volume is left untouched.
    expect(
      readFileSync(join(root, "agent-home", "workspace", "mise.toml"), "utf8"),
    ).toBe("[tools]\n");
  }, 30_000);

  test("propagates the agent server's exit code", async () => {
    const apiUrl = startFakeAdmin();

    const { exitCode } = await runEntrypoint({ apiUrl, serverExitCode: 7 });

    expect(exitCode).toBe(7);
  }, 30_000);

  test("a failing config fetch exits non-zero before any later step runs", async () => {
    configStatus = 500;
    const apiUrl = startFakeAdmin();

    const { exitCode, stderr } = await runEntrypoint({ apiUrl });

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("FATAL: failed to fetch agent config");
    const calls = readLog();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toStartWith("config-fetch");
  }, 30_000);

  test("missing required variables exit non-zero without any network or spawn", async () => {
    // No SHIPWRIGHT_API_URL passed → entrypoint must fail fast. The fake
    // admin runs so any stray request would show up in the log.
    startFakeAdmin();
    const { exitCode, stderr } = await runEntrypoint({});

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("missing required variable: SHIPWRIGHT_API_URL");
    expect(readLog()).toEqual([]);
  }, 30_000);
});
