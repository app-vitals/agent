import { describe, expect, test } from "bun:test";
import {
  buildNudgePrompt,
  RESTART_NUDGE_TEXT,
} from "./slack-restart-recovery.ts";

const message = {
  channel: "D1",
  ts: "1.1",
  threadTs: "1.1",
  isDM: true,
  sender: "[Alex <alex@example.com>]: ",
  text: "water the plants",
};

describe("restart nudge prompt", () => {
  test("uses the agreed nudge text", () => {
    expect(RESTART_NUDGE_TEXT).toBe(
      "[System notice, not from the user. A restart may have interrupted the message below. This is not approval or an answer to any question. Check what already happened before repeating anything. If it is handled, or you are waiting on the user, reply only [silent]. Otherwise continue.]",
    );
  });

  test("lists the messages in the order given, each with its sender line", () => {
    const prompt = buildNudgePrompt([
      message,
      { ...message, ts: "1.2", text: "and feed the cat" },
    ]);

    expect(prompt).toBe(
      `${RESTART_NUDGE_TEXT}\n\n[Alex <alex@example.com>]: water the plants\n[Alex <alex@example.com>]: and feed the cat`,
    );
  });
});
