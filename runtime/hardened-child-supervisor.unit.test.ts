/**
 * Unit: HardenedChildSupervisor's filtered stderr forwarding — the per-window
 * rate limit resets after STDERR_WINDOW_MS and reports what it suppressed,
 * and lines the filter marks exempt bypass the cap.
 */

import { describe, expect, it } from "bun:test";
import {
  type HardenedChildProcess,
  HardenedChildSupervisor,
  type HardenedChildSupervisorOptions,
  STDERR_MAX_LINES_PER_WINDOW,
  STDERR_WINDOW_MS,
} from "./hardened-child-supervisor.ts";

const enc = new TextEncoder();
const tick = () => new Promise((r) => setTimeout(r, 20));

function harness(filterStderr: HardenedChildSupervisorOptions["filterStderr"]) {
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let err!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({ start: (c) => (out = c) });
  const stderr = new ReadableStream<Uint8Array>({ start: (c) => (err = c) });
  let resolveExit!: (n: number) => void;
  const exited = new Promise<number>((r) => (resolveExit = r));
  const child: HardenedChildProcess = {
    pid: 4243,
    stdin: { write: () => {}, end: () => {} },
    stdout,
    stderr,
    exited,
    kill: () => {
      resolveExit(137);
      err.close();
    },
  };
  let clock = 1_000_000;
  const logs: string[] = [];
  const sup = new HardenedChildSupervisor({
    label: "test-child",
    logSubject: "[test] child",
    entryScript: "/nonexistent.ts",
    handoff: () => "{}\n",
    parentEnv: { PATH: "/usr/bin" },
    isLockedDown: () => true,
    timeoutMs: 2_000,
    log: (m) => logs.push(m),
    filterStderr,
    now: () => clock,
    spawn: () => child,
  });
  return {
    sup,
    logs,
    advance: (ms: number) => {
      clock += ms;
    },
    async boot() {
      const started = sup.start();
      await tick();
      out.enqueue(enc.encode(`${JSON.stringify({ type: "locked" })}\n`));
      await tick();
      out.enqueue(
        enc.encode(`${JSON.stringify({ type: "ready", port: 4101 })}\n`),
      );
      await started;
    },
    stderr: (s: string) => err.enqueue(enc.encode(s)),
  };
}

describe("HardenedChildSupervisor stderr rate limit", () => {
  it("resets after the window and flushes the suppressed count", async () => {
    const h = harness((line) => (line.startsWith("op ") ? line : null));
    await h.boot();
    const first = STDERR_MAX_LINES_PER_WINDOW + 5;
    h.stderr(
      Array.from({ length: first }, (_, i) => `op ${i}`).join("\n") + "\n",
    );
    await tick();
    expect(h.logs.filter((l) => l.startsWith("op "))).toHaveLength(
      STDERR_MAX_LINES_PER_WINDOW,
    );
    expect(h.logs.some((l) => l.includes("suppressed"))).toBe(false);

    h.advance(STDERR_WINDOW_MS);
    h.stderr("op after-window\n");
    await tick();
    expect(h.logs).toContain(
      "[test] child log lines suppressed (rate limit): 5",
    );
    expect(h.logs).toContain("op after-window");
    // The flush precedes the first line of the new window.
    expect(
      h.logs.indexOf("[test] child log lines suppressed (rate limit): 5"),
    ).toBeLessThan(h.logs.indexOf("op after-window"));
    await h.sup.stop();
  });

  it("forwards lines marked rateLimited: false past the cap", async () => {
    const h = harness((line) =>
      line.startsWith("audit ")
        ? { line, rateLimited: false }
        : line.startsWith("op ")
          ? line
          : null,
    );
    await h.boot();
    const n = STDERR_MAX_LINES_PER_WINDOW + 10;
    h.stderr(
      Array.from({ length: n }, (_, i) => `op ${i}\naudit ${i}`).join("\n") +
        "\n",
    );
    await tick();
    expect(h.logs.filter((l) => l.startsWith("audit "))).toHaveLength(n);
    expect(h.logs.filter((l) => l.startsWith("op "))).toHaveLength(
      STDERR_MAX_LINES_PER_WINDOW,
    );
    await h.sup.stop();
  });
});
