/**
 * Unit tests for runtime/mcp-proxy-status-report.ts: the proxy's report of
 * each backend's state and advertised tool names to admin.
 */

import { describe, expect, it } from "bun:test";
import type { BackendStatus } from "./mcp-proxy.ts";
import {
  MAX_REPORTED_TOOLS,
  McpStatusReporter,
  toStatusReport,
} from "./mcp-proxy-status-report.ts";

const KEY = "rt-fake-runtime-key";

interface Sent {
  url: string;
  method: string;
  auth: string | null;
  body: unknown;
}

function harness(
  statuses: BackendStatus[],
  respond: () => Response | Promise<Response> = () =>
    new Response(JSON.stringify({ updated: 1 }), { status: 200 }),
) {
  const sent: Sent[] = [];
  const logs: string[] = [];
  let current = statuses;
  const fetchFn = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      method: init.method ?? "GET",
      auth: new Headers(init.headers).get("Authorization"),
      body: JSON.parse(String(init.body)),
    });
    return respond();
  }) as unknown as typeof fetch;
  const reporter = new McpStatusReporter({
    apiUrl: "http://admin.test/",
    agentId: "agent 1",
    apiKey: KEY,
    snapshot: () => current,
    fetch: fetchFn,
    log: (m) => logs.push(m),
  });
  return {
    reporter,
    sent,
    logs,
    set: (next: BackendStatus[]) => {
      current = next;
    },
  };
}

const connected: BackendStatus = {
  name: "docs",
  state: "connected",
  tools: ["search", "read"],
};

describe("toStatusReport", () => {
  it("keeps names and states and only well-formed, unique tool names", () => {
    expect(
      toStatusReport([
        {
          name: "docs",
          state: "connected",
          tools: ["search", "search", "bad name", "[REDACTED]", "a.b-c_d"],
        },
        { name: "down", state: "failed", tools: ["ignored"] },
      ]),
    ).toEqual({
      servers: [
        { name: "docs", state: "connected", tools: ["search", "a.b-c_d"] },
        { name: "down", state: "failed", tools: [] },
      ],
    });
  });

  it("caps the tool list", () => {
    const tools = Array.from(
      { length: MAX_REPORTED_TOOLS + 5 },
      (_, i) => `t${i}`,
    );
    const report = toStatusReport([{ name: "big", state: "connected", tools }]);
    expect(report.servers[0]?.tools.length).toBe(MAX_REPORTED_TOOLS);
  });
});

describe("McpStatusReporter", () => {
  it("PUTs the snapshot to the agent's status endpoint with the runtime key", async () => {
    const t = harness([connected]);
    await t.reporter.report();
    expect(t.sent).toEqual([
      {
        url: "http://admin.test/agents/agent%201/mcp-servers/status",
        method: "PUT",
        auth: `Bearer ${KEY}`,
        body: { servers: [connected] },
      },
    ]);
  });

  it("does not resend an unchanged snapshot, and sends a changed one", async () => {
    const t = harness([connected]);
    await t.reporter.report();
    await t.reporter.report();
    expect(t.sent.length).toBe(1);
    t.set([{ ...connected, state: "needs_reconnect" }]);
    await t.reporter.report();
    expect(t.sent.length).toBe(2);
    // Tools are reported for a connected backend only.
    expect(t.sent[1]?.body).toEqual({
      servers: [{ ...connected, state: "needs_reconnect", tools: [] }],
    });
  });

  it("coalesces reports requested while one is pending", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const t = harness([connected], async () => {
      calls++;
      if (calls === 1) await gate;
      return new Response("{}", { status: 200 });
    });
    const first = t.reporter.report();
    // Let the first report start (and block on the gate).
    while (calls === 0) await new Promise((r) => setTimeout(r, 1));
    t.set([{ ...connected, tools: ["search"] }]);
    const second = t.reporter.report();
    t.set([{ ...connected, tools: [] }]);
    const third = t.reporter.report();
    release();
    await Promise.all([first, second, third]);
    expect(t.sent.length).toBe(2);
    expect(t.sent[1]?.body).toEqual({
      servers: [{ ...connected, tools: [] }],
    });
  });

  it("retries a failed report next time and logs a fixed line, never the key", async () => {
    let status = 500;
    const t = harness(
      [connected],
      () => new Response(`upstream said ${KEY}`, { status }),
    );
    await t.reporter.report();
    expect(t.logs).toEqual(["mcp-proxy: status report failed"]);
    status = 200;
    await t.reporter.report();
    expect(t.sent.length).toBe(2);
    await t.reporter.report();
    expect(t.sent.length).toBe(2);
    expect(JSON.stringify(t.logs)).not.toContain(KEY);
  });

  it("never rejects when fetch throws", async () => {
    const t = harness([connected], () => {
      throw new Error(`network down ${KEY}`);
    });
    await t.reporter.report();
    expect(t.logs).toEqual(["mcp-proxy: status report failed"]);
  });

  it("resend() sends an unchanged snapshot again (after a config sync)", async () => {
    const t = harness([connected]);
    await t.reporter.report();
    await t.reporter.resend();
    expect(t.sent.length).toBe(2);
    expect(t.sent[1]?.body).toEqual({ servers: [connected] });
    await t.reporter.report();
    expect(t.sent.length).toBe(2);
  });

  it("resend() while a report is in flight still sends afterwards", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const t = harness([connected], async () => {
      calls++;
      if (calls === 1) await gate;
      return new Response("{}", { status: 200 });
    });
    const first = t.reporter.report();
    while (calls === 0) await new Promise((r) => setTimeout(r, 1));
    const second = t.reporter.resend();
    release();
    await Promise.all([first, second]);
    expect(t.sent.length).toBe(2);
  });

  it("treats a 404 (admin without the endpoint) as done, silently", async () => {
    const t = harness([connected], () => new Response("", { status: 404 }));
    await t.reporter.report();
    await t.reporter.report();
    expect(t.sent.length).toBe(1);
    expect(t.logs).toEqual([]);
  });
});
