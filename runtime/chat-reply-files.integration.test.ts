/**
 * Integration: reply files travel from the real workspace filesystem through
 * the chat poller into the reply message (fake chat client, real files).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatPoller, type SynthesizeSpeechFn } from "./chat-poller.ts";
import { loadReplyFile } from "./chat-reply-files.ts";
import type { ChatServiceClient } from "./http-chat-service-client.ts";

let root: string;
let ws: string;
let outside: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "reply-files-"));
  ws = join(root, "ws");
  outside = join(root, "outside.txt");
  await mkdir(join(ws, "out"), { recursive: true });
  await writeFile(join(ws, "out", "report.txt"), "hello");
  await writeFile(join(ws, "out", "two.txt"), "two");
  await writeFile(outside, "secret");
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function replyFor(text: string, synthesizeSpeechFn?: SynthesizeSpeechFn) {
  // biome-ignore lint/suspicious/noExplicitAny: captured reply payload
  let sent: any;
  const client = {
    claimMessage: async () => null,
    listThreads: async () => ({
      threads: [{ id: "t1" }],
      total: 1,
      limit: 50,
      offset: 0,
    }),
    heartbeat: async () => ({ cancelRequested: false }),
    getAttachment: async () => null,
    replyToMessage: async (_t: string, _m: string, o: unknown) => {
      sent = o;
    },
  } as unknown as ChatServiceClient;
  client.claimMessage = (async () => ({
    id: "m1",
    body: "hi",
    attachmentFilename: null,
  })) as unknown as ChatServiceClient["claimMessage"];
  const poller = createChatPoller({
    client,
    runner: async () => ({ result: text }) as never,
    workspaceDir: ws,
    ...(synthesizeSpeechFn ? { synthesizeSpeechFn } : {}),
  });
  await poller.pollOnce();
  return sent;
}

describe("chat reply files", () => {
  it("attaches the first named file and lists the rest by name", async () => {
    const sent = await replyFor(
      `Done [upload:${join(ws, "out", "report.txt")}] [upload:out/two.txt]`,
    );
    expect(sent.attachmentFilename).toBe("report.txt");
    expect(Buffer.from(sent.attachmentBytes).toString()).toBe("hello");
    expect(sent.attachmentSize).toBe(5);
    expect(sent.body).toContain("two.txt");
  });

  it("keeps speech audio in the attachment slot and lists upload files by name", async () => {
    const audioPath = join(root, "speech.mp3");
    await writeFile(audioPath, "audio");
    const sent = await replyFor(
      "Done [speak:Done] [upload:out/two.txt]",
      async () => audioPath,
    );
    expect(sent.attachmentFilename).toBe("speech.mp3");
    expect(Buffer.from(sent.attachmentBytes).toString()).toBe("audio");
    expect(sent.body).toContain("two.txt");
  });

  it("attaches nothing for a path outside the workspace but posts the text", async () => {
    const sent = await replyFor(`Here [upload:${outside}]`);
    expect(sent.attachmentBytes).toBeUndefined();
    expect(sent.body).toBe("Here");
  });

  it("posts the original text for an upload-only reply that attaches nothing", async () => {
    const text = `[upload:${outside}]`;
    const sent = await replyFor(text);
    expect(sent.attachmentBytes).toBeUndefined();
    expect(sent.body).toBe(text);
  });

  it("attaches the first qualifying file when an earlier named file is rejected", async () => {
    const sent = await replyFor(
      `Here [upload:${outside}] [upload:out/two.txt]`,
    );
    expect(sent.attachmentFilename).toBe("two.txt");
    expect(Buffer.from(sent.attachmentBytes).toString()).toBe("two");
    expect(sent.body).toBe("Here");
  });

  it("refuses a symlink that escapes the workspace", async () => {
    await symlink(outside, join(ws, "link.txt"));
    expect(await loadReplyFile(ws, "link.txt")).toBeNull();
  });

  it("refuses a file over the size limit", async () => {
    expect(await loadReplyFile(ws, "out/report.txt", 4)).toBeNull();
    expect((await loadReplyFile(ws, "out/report.txt", 5))?.filename).toBe(
      "report.txt",
    );
  });
});
