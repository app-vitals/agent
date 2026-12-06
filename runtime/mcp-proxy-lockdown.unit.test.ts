/**
 * Unit: the stdio-backend lockdown preload (mcp-proxy-lockdown.ts). It runs
 * its check at import time, so each case mocks the hardening call and
 * re-imports the module under a fresh query string with process.exit and
 * stderr stubbed. A real-process case uses the fixture stand-in preload.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from "bun:test";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

const MARKER = "MCP_PROXY_LOCKDOWN_FAILED";
const EXIT_CODE = 78;

class ExitCalled extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

// mock.module is process-wide and mock.restore() does not undo it, so keep the
// real exports and put them back once this file is done.
const realHardening = { ...(await import("./process-hardening.ts")) };
afterAll(() => {
  mock.module("./process-hardening.ts", () => realHardening);
});

let stderr: string[];
let exits: number[];
const realWrite = process.stderr.write.bind(process.stderr);
const realExit = process.exit;
let n = 0;

beforeEach(() => {
  stderr = [];
  exits = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  process.exit = ((code?: number) => {
    exits.push(code ?? 0);
    throw new ExitCalled(code ?? 0);
  }) as typeof process.exit;
});

afterEach(() => {
  process.stderr.write = realWrite;
  process.exit = realExit;
  mock.restore();
});

async function loadPreload(makeProcessNonDumpable: () => void) {
  mock.module("./process-hardening.ts", () => ({ makeProcessNonDumpable }));
  n += 1;
  try {
    await import(`./mcp-proxy-lockdown.ts?case=${n}`);
  } catch (err) {
    if (!(err instanceof ExitCalled)) throw err;
  }
}

describe("mcp-proxy-lockdown preload", () => {
  it("prints the marker line and exits 78 when hardening throws", async () => {
    await loadPreload(() => {
      throw new Error("secret-detail-must-not-leak");
    });
    expect(stderr).toEqual([`${MARKER}\n`]);
    expect(exits).toEqual([EXIT_CODE]);
  });

  it("is silent and does not exit when hardening succeeds and the process is not dumpable", async () => {
    // Root skips the /proc ownership check (it reads everything anyway), so
    // this exercises the success path deterministically on any host.
    const realGetuid = process.getuid;
    process.getuid = () => 0;
    const calls: number[] = [];
    try {
      await loadPreload(() => void calls.push(1));
    } finally {
      process.getuid = realGetuid;
    }
    expect(calls).toEqual([1]);
    expect(stderr).toEqual([]);
    expect(exits).toEqual([]);
  });

  it("fails with the marker when the hardening call is a no-op on a dumpable process", async () => {
    if (!existsSync("/proc/self/environ")) return;
    // A dumpable process owns its /proc/self/environ; report that owner as
    // our (non-root) uid so the check runs the same on any host.
    const owner = statSync("/proc/self/environ").uid;
    if (owner === 0) return;
    const realGetuid = process.getuid;
    const realPlatform = process.platform;
    process.getuid = () => owner;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      // The mocked call does nothing, so the process stays dumpable.
      await loadPreload(() => {});
    } finally {
      process.getuid = realGetuid;
      Object.defineProperty(process, "platform", { value: realPlatform });
    }
    expect(stderr).toEqual([`${MARKER}\n`]);
    expect(exits).toEqual([EXIT_CODE]);
  });
});

describe("failing-preload fixture", () => {
  it("matches the real preload's marker and exit code as a real process", async () => {
    const fixture = join(
      import.meta.dir,
      "fixtures",
      "mcp-proxy",
      "failing-preload.ts",
    );
    const proc = Bun.spawn([process.execPath, fixture], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [err, code] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(err).toBe(`${MARKER}\n`);
    expect(code).toBe(EXIT_CODE);
  });
});
