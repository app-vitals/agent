/**
 * Integration: McpProxySupervisor with a fake child forwards the proxy's
 * operational stderr lines to the runtime log, backend name only, bounded,
 * and never anything else the child writes.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STDERR_MAX_LINES_PER_WINDOW } from "./hardened-child-supervisor.ts";
import { filterProxyLogLine } from "./mcp-proxy-log-forward.ts";
import {
  McpProxySupervisor,
  type ProxyChildProcess,
} from "./mcp-proxy-supervisor.ts";

const SECRET = "sk-live-fake-secret-9d3e";
const enc = new TextEncoder();
const tick = () => new Promise((r) => setTimeout(r, 20));

function harness() {
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let err!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({ start: (c) => (out = c) });
  const stderr = new ReadableStream<Uint8Array>({ start: (c) => (err = c) });
  let resolveExit!: (n: number) => void;
  const exited = new Promise<number>((r) => (resolveExit = r));
  const child: ProxyChildProcess = {
    pid: 4242,
    stdin: { write: () => {}, end: () => {} },
    stdout,
    stderr,
    exited,
    kill: () => {
      resolveExit(137);
      err.close();
    },
  };
  const logs: string[] = [];
  let forwardFlag: boolean | undefined;
  const sup = new McpProxySupervisor({
    apiUrl: "http://admin.test",
    agentId: "a1",
    apiKey: "fake-key",
    claudeJsonPath: join(mkdtempSync(join(tmpdir(), "fwd-")), ".claude.json"),
    parentEnv: { PATH: "/usr/bin" },
    log: (m) => logs.push(m),
    isLockedDown: () => true,
    timeoutMs: 2_000,
    spawn: (_cmd, _env, forward) => {
      forwardFlag = forward;
      return child;
    },
  });
  const say = (
    target: ReadableStreamDefaultController<Uint8Array>,
    s: string,
  ) => target.enqueue(enc.encode(s));
  return {
    sup,
    logs,
    flag: () => forwardFlag,
    async boot() {
      const started = sup.start();
      await tick();
      say(out, `${JSON.stringify({ type: "locked" })}\n`);
      await tick();
      say(out, `${JSON.stringify({ type: "ready", port: 4100 })}\n`);
      await started;
    },
    stderr: (s: string) => say(err, s),
  };
}

describe("mcp-proxy log forwarding", () => {
  it("forwards each operational line with the [mcp-proxy] prefix", async () => {
    const h = harness();
    await h.boot();
    expect(h.flag()).toBe(true);
    h.stderr(
      [
        'mcp-proxy: backend "alpha" failed to connect',
        'mcp-proxy: backend "alpha" failed to list tools',
        'mcp-proxy: backend "beta" exposes zero tools',
        'mcp-proxy: backend "beta" returned 401; re-resolving',
      ].join("\n") + "\n",
    );
    await tick();
    expect(h.logs).toEqual(
      expect.arrayContaining([
        '[mcp-proxy] backend "alpha" failed to connect',
        '[mcp-proxy] backend "alpha" failed to list tools',
        '[mcp-proxy] backend "beta" exposes zero tools',
        '[mcp-proxy] backend "beta" returned 401; re-resolving',
      ]),
    );
    await h.sup.stop();
  });

  it("never forwards a secret or any non-operational stderr text", async () => {
    const h = harness();
    await h.boot();
    h.stderr(
      [
        `Error: connect failed Authorization: Bearer ${SECRET}`,
        `mcp-proxy: backend "alpha" failed to connect: ${SECRET}`,
        `mcp-proxy: backend "${SECRET} x" failed to connect`,
        `mcp-proxy: backend "alpha" failed to connect\r${SECRET}`,
        `${"x".repeat(5000)}${SECRET}`,
      ].join("\n") + "\n",
    );
    await tick();
    expect(h.logs.join("\n")).not.toContain(SECRET);
    expect(h.logs.filter((l) => l.includes("failed to connect"))).toEqual([]);
    await h.sup.stop();
  });

  it("bounds a flood to the per-window cap and reports the rest", async () => {
    const h = harness();
    await h.boot();
    const n = STDERR_MAX_LINES_PER_WINDOW + 30;
    h.stderr(`${'mcp-proxy: backend "alpha" failed to connect\n'.repeat(n)}`);
    await tick();
    const forwarded = h.logs.filter((l) => l.includes("failed to connect"));
    expect(forwarded.length).toBe(STDERR_MAX_LINES_PER_WINDOW);
    await h.sup.stop();
    await tick();
    expect(h.logs.some((l) => l.includes("suppressed"))).toBe(true);
  });
});

describe("mcp-proxy audit and failure lines", () => {
  it("forwards mcp_proxy_call audit records past the rate limit", async () => {
    const h = harness();
    await h.boot();
    const audit = (tool: string) =>
      JSON.stringify({
        event: "mcp_proxy_call",
        backend: "alpha",
        tool,
        outcome: "ok",
      });
    const n = STDERR_MAX_LINES_PER_WINDOW + 5;
    h.stderr(
      Array.from(
        { length: n },
        (_, i) =>
          `mcp-proxy: backend "alpha" failed to connect\n${audit(`t${i}`)}`,
      ).join("\n") + "\n",
    );
    await tick();
    const audits = h.logs.filter((l) => l.includes('"mcp_proxy_call"'));
    expect(audits).toHaveLength(n);
    expect(JSON.parse(audits[0] as string)).toEqual({
      event: "mcp_proxy_call",
      backend: "alpha",
      tool: "t0",
      outcome: "ok",
    });
    await h.sup.stop();
  });

  it("forwards the fixed child failure messages", async () => {
    const h = harness();
    await h.boot();
    h.stderr(
      [
        'mcp-proxy: backend "alpha" re-resolve failed',
        'mcp-proxy: backend "alpha" connector refused or failed',
        "mcp-proxy: registry fetch failed; keeping current registry",
        "mcp-proxy: registry fetch returned 503; keeping current registry",
        "mcp-proxy: registry response is malformed; keeping current",
        "[mcp-proxy] exiting: mcp-proxy: handoff is not valid JSON",
        `[mcp-proxy] exiting: fetch failed for https://x.test/?token=${SECRET}`,
      ].join("\n") + "\n",
    );
    await tick();
    expect(h.logs).toEqual(
      expect.arrayContaining([
        '[mcp-proxy] backend "alpha" re-resolve failed',
        '[mcp-proxy] backend "alpha" connector refused or failed',
        "[mcp-proxy] registry fetch failed; keeping current registry",
        "[mcp-proxy] registry fetch returned 503; keeping current registry",
        "[mcp-proxy] registry response is malformed; keeping current",
        "[mcp-proxy] exiting: mcp-proxy: handoff is not valid JSON",
        "[mcp-proxy] exiting (reason withheld)",
      ]),
    );
    expect(h.logs.join("\n")).not.toContain(SECRET);
    await h.sup.stop();
  });
});

describe("filterProxyLogLine", () => {
  it("rebuilds audit records from validated fields only", () => {
    const rebuilt = (v: unknown) => {
      const r = filterProxyLogLine(JSON.stringify(v));
      return r && typeof r !== "string" ? JSON.parse(r.line) : r;
    };
    expect(
      rebuilt({
        event: "mcp_proxy_call",
        backend: null,
        tool: `Bearer ${SECRET} x`,
        outcome: "denied",
        extra: SECRET,
      }),
    ).toEqual({
      event: "mcp_proxy_call",
      backend: null,
      tool: "<invalid>",
      outcome: "denied",
    });
    expect(
      rebuilt({
        event: "mcp_proxy_call",
        backend: `a ${SECRET}`,
        tool: "t",
        outcome: "ok",
      }),
    ).toEqual({
      event: "mcp_proxy_call",
      backend: "<invalid>",
      tool: "t",
      outcome: "ok",
    });
    expect(
      rebuilt({
        event: "mcp_proxy_call",
        backend: "a",
        tool: "t",
        outcome: SECRET,
      }),
    ).toBe(null);
  });

  it("rejects lines that are not exactly an operational message", () => {
    expect(filterProxyLogLine('mcp-proxy: backend "a" failed to close')).toBe(
      null,
    );
    expect(filterProxyLogLine("boom")).toBe(null);
  });

  it("forwards the name-only warnings when the name is safe", () => {
    expect(
      filterProxyLogLine(
        'mcp-proxy: built-in Slack entry "slack" skipped: no bot token',
      ),
    ).toBe('[mcp-proxy] built-in Slack entry "slack" skipped: no bot token');
    expect(
      filterProxyLogLine(
        'mcp-proxy: duplicate backend "alpha"; using the first',
      ),
    ).toBe('[mcp-proxy] duplicate backend "alpha"; using the first');
    expect(filterProxyLogLine("mcp-proxy: onToolListChanged threw")).toBe(
      "[mcp-proxy] onToolListChanged threw",
    );
    expect(filterProxyLogLine("mcp-proxy: onStatusChange threw")).toBe(
      "[mcp-proxy] onStatusChange threw",
    );
    expect(filterProxyLogLine("mcp-proxy: status report failed")).toBe(
      "[mcp-proxy] status report failed",
    );
  });

  it("drops the name-only warnings when the name is unsafe", () => {
    for (const name of [`a ${SECRET}`, 'a"b', "", "-a", "a\\nb"]) {
      expect(
        filterProxyLogLine(
          `mcp-proxy: built-in Slack entry "${name}" skipped: no bot token`,
        ),
      ).toBe(null);
      expect(
        filterProxyLogLine(
          `mcp-proxy: duplicate backend "${name}"; using the first`,
        ),
      ).toBe(null);
    }
    expect(
      filterProxyLogLine(
        'mcp-proxy: duplicate backend "alpha"; using the first x',
      ),
    ).toBe(null);
    expect(filterProxyLogLine("mcp-proxy: onToolListChanged threw x")).toBe(
      null,
    );
    expect(
      filterProxyLogLine(`mcp-proxy: status report failed ${SECRET}`),
    ).toBe(null);
  });
});
