import { describe, expect, it } from "bun:test";
import { runProxyChild } from "./mcp-proxy-child.ts";
import {
  type ChildEvent,
  encodeHandoff,
  type ProxyHandoff,
} from "./mcp-proxy-protocol.ts";

const HANDOFF: ProxyHandoff = {
  apiUrl: "http://admin.test",
  agentId: "a1",
  apiKey: "unit-fake-runtime-key-789",
};

/** A controllable stdin: the test pushes lines and closes it. */
function controlledStdin() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const enc = new TextEncoder();
  return {
    stream,
    write: (s: string) => controller.enqueue(enc.encode(s)),
    end: () => controller.close(),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

function harness() {
  const steps: string[] = [];
  const events: ChildEvent[] = [];
  const stdin = controlledStdin();
  let received: ProxyHandoff | null = null;
  const done = runProxyChild({
    harden: () => steps.push("harden"),
    stdin: stdin.stream,
    emit: (e) => {
      steps.push(`emit:${e.type}`);
      events.push(e);
    },
    start: async (handoff) => {
      received = handoff;
      steps.push("start");
      return {
        port: 4100,
        refresh: async () => {
          steps.push("refresh");
        },
        close: async () => {
          steps.push("close");
        },
      };
    },
  });
  return { steps, events, stdin, done, received: () => received };
}

describe("runProxyChild", () => {
  it("hardens before reading stdin, then takes the handoff and reports ready", async () => {
    const h = harness();
    await tick();
    // Locked down and announced before any credential is sent.
    expect(h.steps).toEqual(["harden", "emit:locked"]);
    expect(h.received()).toBeNull();

    h.stdin.write(encodeHandoff(HANDOFF));
    await tick();
    expect(h.received()).toEqual(HANDOFF);
    expect(h.events).toEqual([
      { type: "locked" },
      { type: "ready", port: 4100 },
    ]);

    h.stdin.end();
    await h.done;
    expect(h.steps.at(-1)).toBe("close");
  });

  it("refreshes on each refresh line and acknowledges it", async () => {
    const h = harness();
    h.stdin.write(encodeHandoff(HANDOFF));
    h.stdin.write("refresh\nbogus\nrefresh\n");
    await tick();
    expect(h.steps.filter((s) => s === "refresh").length).toBe(2);
    expect(h.events.filter((e) => e.type === "refreshed").length).toBe(2);
    h.stdin.end();
    await h.done;
  });

  it("exits (closing the proxy) when stdin closes, i.e. the runtime is gone", async () => {
    const h = harness();
    h.stdin.write(encodeHandoff(HANDOFF));
    await tick();
    h.stdin.end();
    await h.done;
    expect(h.steps).toEqual([
      "harden",
      "emit:locked",
      "start",
      "emit:ready",
      "close",
    ]);
  });

  it("never reads stdin when hardening fails", async () => {
    const stdin = controlledStdin();
    stdin.write(encodeHandoff(HANDOFF));
    let started = false;
    const err = await runProxyChild({
      harden: () => {
        throw new Error("prctl failed");
      },
      stdin: stdin.stream,
      emit: () => {},
      start: async () => {
        started = true;
        throw new Error("unreachable");
      },
    }).catch((e: Error) => e);
    expect((err as Error).message).toBe("prctl failed");
    expect(started).toBe(false);
  });

  it("fails on a missing or malformed handoff without echoing it", async () => {
    const missing = controlledStdin();
    missing.end();
    const noStart = {
      harden: () => {},
      emit: () => {},
      start: async () => {
        throw new Error("unreachable");
      },
    };
    expect(
      await runProxyChild({ ...noStart, stdin: missing.stream }).catch(
        (e: Error) => e.message,
      ),
    ).toMatch(/no handoff/);

    const bad = controlledStdin();
    bad.write(`{"apiKey":"${HANDOFF.apiKey}"}\n`);
    const msg = await runProxyChild({ ...noStart, stdin: bad.stream }).catch(
      (e: Error) => e.message,
    );
    expect(msg).toMatch(/handoff/);
    expect(msg).not.toContain(HANDOFF.apiKey);
  });
});
