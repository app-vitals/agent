/**
 * Integration: the proxy child entry (mcp-proxy-main.ts). It wires real stdio, so
 * each case runs it as a process against a stub admin API: handoff read from
 * stdin, `locked` then `ready` on stdout, and a non-zero exit on failure.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { encodeHandoff, parseChildEvent } from "./mcp-proxy-protocol.ts";

const MAIN = join(import.meta.dir, "mcp-proxy-main.ts");
const AGENT_ID = "main-test-agent";
const KEY = "test-fake-runtime-key-31d9";

let stopAdmin: (() => void) | undefined;
afterEach(() => {
  stopAdmin?.();
  stopAdmin = undefined;
});

function startAdmin(): string {
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const ok =
        new URL(req.url).pathname ===
          `/agents/${AGENT_ID}/mcp-servers/resolved` &&
        req.headers.get("authorization") === `Bearer ${KEY}`;
      return ok
        ? Response.json({ servers: [] })
        : new Response("{}", { status: 403 });
    },
  });
  stopAdmin = () => void srv.stop(true);
  return `http://127.0.0.1:${srv.port}`;
}

function spawnMain() {
  return Bun.spawn([process.execPath, MAIN], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "" },
  });
}

function eventTypes(stdout: string) {
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => parseChildEvent(l));
}

describe("mcp-proxy-main entry", () => {
  it("reads the handoff from stdin, emits locked then ready, exits 0 on stdin close", async () => {
    const proc = spawnMain();
    proc.stdin.write(
      encodeHandoff({ apiUrl: startAdmin(), agentId: AGENT_ID, apiKey: KEY }),
    );
    await proc.stdin.flush();

    // Read stdout until both events have arrived.
    const reader = proc.stdout.getReader();
    let out = "";
    while (!out.includes('"ready"')) {
      const { value, done } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    const events = eventTypes(out);
    expect(events.map((e) => e?.type)).toEqual(["locked", "ready"]);
    const ready = events[1];
    expect(ready?.type === "ready" && ready.port).toBeGreaterThan(0);

    await proc.stdin.end();
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stderr).text()).not.toContain(KEY);
  });

  it("emits locked then exits 1 when stdin closes without a handoff", async () => {
    const proc = spawnMain();
    await proc.stdin.end();
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(eventTypes(out).map((e) => e?.type)).toEqual(["locked"]);
    expect(err).toContain(
      "[mcp-proxy] exiting: mcp-proxy: no handoff on stdin",
    );
    expect(code).toBe(1);
  });

  it("exits 1 without echoing the credential when the handoff is malformed", async () => {
    const proc = spawnMain();
    proc.stdin.write(`not-json-${KEY}\n`);
    await proc.stdin.end();
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(eventTypes(out).map((e) => e?.type)).toEqual(["locked"]);
    expect(err).toContain("[mcp-proxy] exiting:");
    expect(err).not.toContain(KEY);
    expect(code).toBe(1);
  });
});
