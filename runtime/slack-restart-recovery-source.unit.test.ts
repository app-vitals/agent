import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSlackPendingStore,
  createSlackRecoverySource,
  type SlackPendingMessage,
} from "./slack-restart-recovery.ts";
import { recoverFromSource } from "./startup-recovery.ts";

let dir: string;
let lines: string[];
let spy: { mockRestore(): void };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "slack-source-"));
  lines = [];
  spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  spy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const message = (ts: string, threadTs = "1.0"): SlackPendingMessage => ({
  channel: "D1",
  ts,
  threadTs,
  isDM: true,
  sender: "[Alex <alex@example.com>]: ",
  senderEmail: "alex@example.com",
  text: "water the plants",
});

/** A store as one agent process sees it. */
const openStore = () =>
  createSlackPendingStore({ file: join(dir, "pending.json") });

interface StartOptions {
  isStopping?: () => boolean;
  isBlocked?: () => boolean;
  isAllowed?: (email: string | undefined) => boolean;
  finished?: boolean;
}

/** One start: runs a fresh process's Slack source through the layer. */
async function start(options: StartOptions = {}) {
  const nudged: string[][] = [];
  const store = openStore();
  const source = createSlackRecoverySource({
    store,
    isStopping: options.isStopping ?? (() => false),
    isBlocked: options.isBlocked ?? (() => false),
    isAllowed: options.isAllowed ?? (() => true),
    nudge: async (messages) => {
      nudged.push(messages.map((m) => m.ts));
      return options.finished ?? true;
    },
  });
  lines = [];
  await recoverFromSource(source);
  return { nudged, store, lines };
}

const line = (result: string, item = "D1/1.0") =>
  `[recovery] source=slack item=${item} attempt=1 result=${result}`;

describe("Slack recovery source", () => {
  test("nudges an interrupted thread once, oldest message first", async () => {
    await openStore().add(message("1.2"));
    await openStore().add(message("1.1"));

    const first = await start();

    expect(first.nudged).toEqual([["1.1", "1.2"]]);
    expect(first.lines).toEqual([
      line("interrupted"),
      line("resumed"),
      line("finished"),
    ]);
  });

  test("reports a nudge that did not complete", async () => {
    await openStore().add(message("1.1"));

    const result = await start({ finished: false });

    expect(result.lines.at(-1)).toBe(line("interrupted_again"));
  });

  test("reports a leftover nudged record as gave_up once, without nudging", async () => {
    await openStore().add(message("1.1"));
    await start({ finished: false });

    const second = await start();
    const third = await start();

    expect(second.nudged).toEqual([]);
    expect(second.lines).toEqual([line("gave_up")]);
    expect(third.lines).toEqual([]);
    // Kept, so a redelivery is still recognised.
    expect(await third.store.add(message("1.1"))).toBe(false);
  });

  test.each([
    ["stopping", { isStopping: () => true }],
    ["blocked", { isBlocked: () => true }],
  ])("leaves records unclaimed while %s", async (_name, options) => {
    await openStore().add(message("1.1"));

    const gated = await start(options);
    const later = await start();

    expect(gated.lines).toEqual([]);
    expect(later.nudged).toEqual([["1.1"]]);
  });

  test("drops a thread whose sender is no longer allowed", async () => {
    await openStore().add(message("1.1"));

    const result = await start({ isAllowed: () => false });

    expect(result.nudged).toEqual([]);
    expect(result.lines).toEqual([line("gave_up")]);
    expect(await result.store.countInterruptedThreads?.()).toBe(0);
  });

  test("counts interrupted threads without claiming them", async () => {
    await openStore().add(message("1.1"));
    await openStore().add(message("1.2"));
    await openStore().add(message("2.1", "2.0"));
    const store = openStore();

    expect(await store.countInterruptedThreads?.()).toBe(2);
    expect((await store.claimInterrupted()).length).toBe(2);
  });

  test("never logs message text or sender details", async () => {
    await openStore().add(message("1.1"));

    const result = await start();

    expect(result.lines.join("\n")).not.toContain("water");
    expect(result.lines.join("\n")).not.toContain("Alex");
    expect(result.lines.join("\n")).not.toContain("example.com");
  });
});
