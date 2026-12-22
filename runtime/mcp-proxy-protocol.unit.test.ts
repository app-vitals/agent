import { describe, expect, it } from "bun:test";
import {
  encodeChildEvent,
  encodeHandoff,
  parseChildEvent,
  parseHandoff,
  readLines,
} from "./mcp-proxy-protocol.ts";

const KEY = "unit-fake-runtime-key-123";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<string[]> {
  const out: string[] = [];
  for await (const line of readLines(stream)) out.push(line);
  return out;
}

describe("readLines", () => {
  it("splits lines across chunk boundaries and drops blank lines", async () => {
    expect(
      await collect(streamOf(['{"a":', "1}\nrefr", "esh\n\n", "last"])),
    ).toEqual(['{"a":1}', "refresh", "last"]);
  });

  it("drops an over-long line split across chunks, including its tail", async () => {
    // The first chunk alone exceeds the cap; the short tail that follows in
    // the next chunk belongs to the same line and must not be yielded.
    const out: string[] = [];
    for await (const line of readLines(
      streamOf(["aaaaaaaaaaaa", "SECRET\nok\n"]),
      8,
    )) {
      out.push(line);
    }
    expect(out).toEqual(["ok"]);
  });

  it("drops an over-long unterminated line at end of stream", async () => {
    const out: string[] = [];
    for await (const line of readLines(
      streamOf(["ok\n", "aaaaaaaaaaaa", "SECRET"]),
      8,
    )) {
      out.push(line);
    }
    expect(out).toEqual(["ok"]);
  });

  it("ends when the stream ends", async () => {
    expect(await collect(streamOf([]))).toEqual([]);
  });
});

describe("handoff", () => {
  it("round-trips through one line", () => {
    const line = encodeHandoff({
      apiUrl: "http://admin.test",
      agentId: "a1",
      apiKey: KEY,
    });
    expect(line.endsWith("\n")).toBe(true);
    expect(line.trim()).not.toContain("\n");
    expect(parseHandoff(line.trim())).toEqual({
      apiUrl: "http://admin.test",
      agentId: "a1",
      apiKey: KEY,
    });
  });

  it("carries the Slack bot token only when present", () => {
    const base = { apiUrl: "http://admin.test", agentId: "a1", apiKey: KEY };
    expect(encodeHandoff(base)).not.toContain("slackBotToken");
    const line = encodeHandoff({ ...base, slackBotToken: "xoxb-unit-fake" });
    expect(parseHandoff(line.trim())).toEqual({
      ...base,
      slackBotToken: "xoxb-unit-fake",
    });
    expect(() =>
      parseHandoff(JSON.stringify({ ...base, slackBotToken: "" })),
    ).toThrow(/slackBotToken/);
    expect(() =>
      parseHandoff(JSON.stringify({ ...base, slackBotToken: 5 })),
    ).toThrow(/slackBotToken/);
  });

  it("rejects malformed or incomplete input without echoing it", () => {
    for (const bad of [
      "not json",
      JSON.stringify({ apiUrl: "http://x", agentId: "a1" }),
      JSON.stringify({ apiUrl: "http://x", agentId: "", apiKey: KEY }),
      JSON.stringify({ apiUrl: 1, agentId: "a1", apiKey: KEY }),
      JSON.stringify([KEY]),
    ]) {
      let err: Error | undefined;
      try {
        parseHandoff(bad);
      } catch (e) {
        err = e as Error;
      }
      expect(err).toBeInstanceOf(Error);
      expect(err?.message).not.toContain(KEY);
    }
  });
});

describe("parseChildEvent", () => {
  it("parses known events and ignores anything else", () => {
    expect(parseChildEvent('{"type":"locked"}')).toEqual({ type: "locked" });
    expect(parseChildEvent('{"type":"ready","port":4321}')).toEqual({
      type: "ready",
      port: 4321,
    });
    expect(parseChildEvent('{"type":"refreshed"}')).toEqual({
      type: "refreshed",
    });
    expect(parseChildEvent('{"type":"ready","port":"x"}')).toBeNull();
    expect(parseChildEvent('{"type":"other"}')).toBeNull();
    expect(parseChildEvent("garbage")).toBeNull();
  });
});

describe("encodeChildEvent", () => {
  it("emits one JSON line that parseChildEvent reads back", () => {
    for (const event of [
      { type: "locked" },
      { type: "ready", port: 4321 },
      { type: "refreshed" },
    ] as const) {
      const line = encodeChildEvent(event);
      expect(line.endsWith("\n")).toBe(true);
      expect(parseChildEvent(line.trim())).toEqual(event);
    }
  });
});
