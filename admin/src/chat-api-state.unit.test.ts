/**
 * admin/src/chat-api-state.unit.test.ts
 * The chat API's message state model, reply lookup, marker stripping and
 * console link building.
 */

import { describe, expect, it } from "bun:test";
import {
  consoleThreadLink,
  deriveMessageState,
  findReply,
  newestUserMessage,
  toChatApiMessage,
} from "./chat-api-state.ts";
import type { ChatMessage } from "./http-chat-client.ts";

const NOW = new Date("2026-01-01T00:10:00.000Z");

function msg(over: Partial<ChatMessage> & { id: string }): ChatMessage {
  return {
    threadId: "t1",
    role: "user",
    body: "hi",
    createdAt: "2026-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
    ...over,
  };
}

describe("deriveMessageState", () => {
  it("queued: not claimed", () => {
    expect(
      deriveMessageState({ message: msg({ id: "u" }), reply: null, now: NOW }),
    ).toEqual({ state: "queued" });
  });

  it("working: phase and seconds since the heartbeat", () => {
    const m = msg({
      id: "u",
      claimed: true,
      claimedBy: "agent-1",
      claimedAt: "2026-01-01T00:00:00.000Z",
      heartbeatAt: "2026-01-01T00:09:30.000Z",
      progressPhase: "reading",
    });
    expect(deriveMessageState({ message: m, reply: null, now: NOW })).toEqual({
      state: "working",
      phase: "reading",
      secondsSinceHeartbeat: 30,
      cancelRequested: false,
    });
  });

  it("working: falls back to the claim time before the first heartbeat", () => {
    const m = msg({
      id: "u",
      claimedBy: "agent-1",
      claimedAt: "2026-01-01T00:09:00.000Z",
      cancelRequestedAt: "2026-01-01T00:09:59.000Z",
    });
    expect(deriveMessageState({ message: m, reply: null, now: NOW })).toEqual({
      state: "working",
      phase: null,
      secondsSinceHeartbeat: 60,
      cancelRequested: true,
    });
  });

  it("replied: carries the reply id", () => {
    const u = msg({ id: "u", repliedAt: "2026-01-01T00:01:00.000Z" });
    const r = msg({ id: "r", role: "assistant", inReplyToMessageId: "u" });
    expect(deriveMessageState({ message: u, reply: r, now: NOW })).toEqual({
      state: "replied",
      replyId: "r",
    });
  });

  it("cancelled, stalled and incomplete come from the reply's errorKind", () => {
    const u = msg({ id: "u", repliedAt: "2026-01-01T00:01:00.000Z" });
    const reply = (errorKind: string) =>
      msg({ id: "r", role: "assistant", errorKind });
    expect(
      deriveMessageState({ message: u, reply: reply("cancelled"), now: NOW }),
    ).toEqual({ state: "cancelled", replyId: "r" });
    expect(
      deriveMessageState({ message: u, reply: reply("stalled"), now: NOW }),
    ).toEqual({ state: "stalled", replyId: "r" });
    expect(
      deriveMessageState({ message: u, reply: reply("timeout"), now: NOW }),
    ).toEqual({ state: "incomplete", replyId: "r", errorKind: "timeout" });
    expect(
      deriveMessageState({ message: u, reply: reply("incomplete"), now: NOW }),
    ).toEqual({ state: "incomplete", replyId: "r", errorKind: "incomplete" });
  });

  it("replied with a null reply id when the reply is gone", () => {
    const u = msg({ id: "u", repliedAt: "2026-01-01T00:01:00.000Z" });
    expect(deriveMessageState({ message: u, reply: null, now: NOW })).toEqual({
      state: "replied",
      replyId: null,
    });
  });
});

describe("findReply and newestUserMessage", () => {
  const u1 = msg({
    id: "u1",
    createdAt: "2026-01-01T00:00:00.000Z",
    repliedAt: "2026-01-01T00:03:00.000Z",
  });
  const u2 = msg({
    id: "u2",
    createdAt: "2026-01-01T00:01:00.000Z",
    repliedAt: "2026-01-01T00:04:00.000Z",
  });
  const r2 = msg({
    id: "r2",
    role: "assistant",
    createdAt: "2026-01-01T00:04:00.000Z",
    inReplyToMessageId: "u2",
  });
  const r1 = msg({
    id: "r1",
    role: "assistant",
    createdAt: "2026-01-01T00:03:00.000Z",
    inReplyToMessageId: "u1",
  });

  it("uses the reply link", () => {
    expect(findReply([r2, u2, r1, u1], u1)?.id).toBe("r1");
    expect(findReply([r2, u2, r1, u1], u2)?.id).toBe("r2");
  });

  it("falls back to the next unlinked assistant message for older replies", () => {
    const legacy = msg({
      id: "old",
      role: "assistant",
      createdAt: "2026-01-01T00:02:00.000Z",
    });
    expect(findReply([legacy, u1], u1)?.id).toBe("old");
  });

  it("finds nothing for an unanswered message", () => {
    const open = msg({ id: "open", createdAt: "2026-01-01T00:05:00.000Z" });
    expect(findReply([r1, r2, open], open)).toBeNull();
  });

  it("newest user message decides the thread", () => {
    expect(newestUserMessage([r2, u2, r1, u1])?.id).toBe("u2");
    expect(newestUserMessage([r1])).toBeNull();
  });
});

describe("toChatApiMessage", () => {
  it("strips reply markers and lists uploaded file names", () => {
    const m = msg({
      id: "r",
      role: "assistant",
      body: "Here it is [upload:/workspace/out/report.pdf] [react:tada] [plan:https://example.com/p]\n[silent]",
      attachmentFilename: "report.pdf",
      attachmentSize: 12,
      inReplyToMessageId: "u",
    });
    const out = toChatApiMessage({ message: m, context: [], now: NOW });
    expect(out.text).toBe("Here it is");
    expect(out.uploadedFiles).toEqual(["report.pdf"]);
    expect(out.planUrls).toEqual(["https://example.com/p"]);
    expect(out.attachment).toEqual({ filename: "report.pdf", size: 12 });
    expect(out.inReplyToMessageId).toBe("u");
    expect(out.state).toBeUndefined();
  });

  it("keeps user text verbatim and adds the state", () => {
    const u = msg({
      id: "u",
      body: "literal [upload:/x]",
      authorEmail: "sam@example.com",
      origin: "mcp",
    });
    const out = toChatApiMessage({ message: u, context: [u], now: NOW });
    expect(out.text).toBe("literal [upload:/x]");
    expect(out.uploadedFiles).toEqual([]);
    expect(out.authorEmail).toBe("sam@example.com");
    expect(out.origin).toBe("mcp");
    expect(out.state).toEqual({ state: "queued" });
  });

  it("never carries attachment bytes", () => {
    const u = {
      ...msg({ id: "u", attachmentFilename: "a.txt", attachmentSize: 1 }),
      attachmentBytes: "AAAA",
    } as ChatMessage;
    const out = toChatApiMessage({ message: u, context: [], now: NOW });
    expect(JSON.stringify(out)).not.toContain("attachmentBytes");
  });
});

describe("consoleThreadLink", () => {
  it("builds the console thread URL from the base", () => {
    expect(
      consoleThreadLink({
        baseUrl: "https://admin.example.com/",
        agentId: "a 1",
        threadId: "t1",
      }),
    ).toBe("https://admin.example.com/admin/chat/a%201/threads/t1");
  });

  it("keeps a base path", () => {
    expect(
      consoleThreadLink({
        baseUrl: "https://example.com/ops",
        agentId: "a1",
        threadId: "t1",
      }),
    ).toBe("https://example.com/ops/admin/chat/a1/threads/t1");
  });

  it("is omitted when the base is unset, blank or not http(s)", () => {
    for (const baseUrl of [
      undefined,
      "",
      "  ",
      "not a url",
      "ftp://x.example",
    ]) {
      expect(
        consoleThreadLink({ baseUrl, agentId: "a1", threadId: "t1" }),
      ).toBeUndefined();
    }
  });
});
