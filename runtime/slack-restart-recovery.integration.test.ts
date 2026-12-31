/**
 * Restart recovery for Slack threads: createSlackApp() with a real record
 * store in a temporary state directory and a fake runner. A "restart" is a
 * second app and store over the same directory, while the first run never
 * settled. No mock.module(), no global overrides.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentAccountStatusRef } from "./agent-account-status-ref.ts";
import { RunAbortedError } from "./agent-run/types.ts";
import { createAgentSlackMembershipRef } from "./agent-slack-membership-ref.ts";
import { createAgentTrialExpiryRef } from "./agent-trial-expiry-ref.ts";
import { NoopChatTokenReporter } from "./chat-token-reporter.ts";
import { createRunClaude } from "./claude.ts";
import { createFileSessionStore, threadKey } from "./sessions.ts";
import {
  createSlackPendingStore,
  RESTART_NUDGE_TEXT,
} from "./slack-restart-recovery.ts";
import { createSlackApp, type SlackRunner } from "./slack.ts";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const SENDER_LINE = "[Alex <alex@example.com>]: ";

type HandlerFn = (args: unknown) => Promise<void>;

let dir: string;
let recordFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "slack-recovery-"));
  recordFile = join(dir, "state", "slack-pending.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeClient() {
  return {
    auth: { test: mock(async () => ({ team_id: "T1" })) },
    agents: { sessions: { setStatus: mock(async (_a: unknown) => {}) } },
    reactions: { add: mock(async (_a: unknown) => {}) },
    files: { uploadV2: mock(async (_a: unknown) => {}) },
    chat: {
      postMessage: mock(async (_a: unknown) => ({ ts: "9.1" })),
      startStream: mock(async (_a: unknown) => ({ ts: "stream.1" })),
      appendStream: mock(async (_a: unknown) => {}),
      stopStream: mock(async (_a: unknown) => {}),
    },
  };
}

interface RunnerCall {
  prompt: string;
  sessionKey?: string;
  signal?: AbortSignal;
  env?: Record<string, string>;
}

/** A runner that records its calls and answers with `behave`. */
function fakeRunner(behave: (call: RunnerCall) => Promise<string> | string) {
  const calls: RunnerCall[] = [];
  const run: SlackRunner = async (prompt, sessionKey, _p, signal, env) => {
    const call = { prompt, sessionKey, signal, env };
    calls.push(call);
    return { result: await behave(call) };
  };
  return { run, calls };
}

/** A run that the "process exit" cuts off: it never settles. */
const hang = () => new Promise<string>(() => {});

interface ProcessOptions {
  isStopping?: () => boolean;
  membershipRef?: ReturnType<typeof createAgentSlackMembershipRef>;
  accountStatusRef?: ReturnType<typeof createAgentAccountStatusRef>;
  now?: () => Date;
  file?: string;
}

/** One agent process: its own record store and Slack app over `dir`. */
function startProcess(runner: SlackRunner, options: ProcessOptions = {}) {
  const client = makeClient();
  const say = mock(async (_a: unknown) => ({ ts: "9.2" }));
  const handlers: Record<string, HandlerFn> = {};
  let nudge: (() => Promise<void>) | undefined;

  createSlackApp(
    runner,
    (text) => text,
    threadKey,
    () => ({
      client,
      message: (h: HandlerFn) => {
        handlers.message = h;
      },
      event: (type: string, h: HandlerFn) => {
        handlers[type] = h;
      },
    }),
    { botToken: "test-bot", appToken: "test-app", signingSecret: "test" },
    { captureException: () => {}, captureMessage: () => {} },
    async () => "/tmp/attachment.txt",
    {},
    async () => null,
    async () => null,
    async () => "Alex",
    "UBOT",
    async () => ({ messages: [] }),
    async () => undefined,
    undefined,
    new NoopChatTokenReporter(),
    async () => "alex@example.com",
    options.membershipRef ?? createAgentSlackMembershipRef(),
    createAgentTrialExpiryRef(),
    options.accountStatusRef ?? createAgentAccountStatusRef(),
    undefined,
    {
      store: createSlackPendingStore({
        file: options.file ?? recordFile,
        clock: options.now ? { now: options.now } : undefined,
      }),
      isStopping: options.isStopping,
      bindNudge: (fn) => {
        nudge = fn;
      },
    },
  );

  return {
    client,
    say,
    nudge: () => nudge?.() ?? Promise.reject(new Error("no nudge bound")),
    dm: (ts: string, text: string, extra: Record<string, unknown> = {}) =>
      handlers.message({
        message: {
          channel: "D1",
          channel_type: "im",
          ts,
          text,
          user: "U1",
          ...extra,
        },
        say,
        client,
      }),
    mention: (ts: string, text: string, threadTs?: string) =>
      handlers.app_mention({
        event: {
          channel: "C1",
          ts,
          thread_ts: threadTs,
          text,
          user: "U1",
        },
        say,
        client,
      }),
    stop: () =>
      handlers.agent_session_stopped({
        event: { channel: "D1", streaming_message_ts: "stream.1" },
        client,
      }),
  };
}

interface StoredRecord {
  ts: string;
  text: string;
  nudged?: boolean;
}

function records(): StoredRecord[] {
  try {
    return JSON.parse(readFileSync(recordFile, "utf8")) as StoredRecord[];
  } catch {
    return [];
  }
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (done()) return;
    await Bun.sleep(5);
  }
  throw new Error("condition not reached");
}

/** Leaves unfinished DM records behind, as a killed process would. */
async function interrupt(...messages: [ts: string, text: string][]) {
  const runner = fakeRunner(hang);
  const first = startProcess(runner.run);
  for (const [ts, text] of messages) {
    void first.dm(ts, text, { thread_ts: "1.0" });
  }
  await until(() => records().length === messages.length);
  await until(() => runner.calls.length === messages.length);
}

// ─── Recording ────────────────────────────────────────────────────────────────

describe("recording accepted messages", () => {
  test("records a DM before the run and removes it once the reply is posted", async () => {
    let during: StoredRecord[] = [];
    const runner = fakeRunner(() => {
      during = records();
      return "done";
    });
    const app = startProcess(runner.run);

    await app.dm("1.1", "water the plants");

    expect(during.map((r) => r.text)).toEqual(["water the plants"]);
    expect(records()).toEqual([]);
    expect(statSync(recordFile).mode & 0o777).toBe(0o600);
  });

  test.each([
    ["a [silent] reply", "[silent]"],
    ["an empty reply", ""],
    ["a markers-only reply", "[react:eyes]"],
  ])("removes the record after %s", async (_name, result) => {
    const app = startProcess(fakeRunner(() => result).run);

    await app.dm("1.1", "hello");

    expect(records()).toEqual([]);
  });

  test("removes the record once the error is posted", async () => {
    const app = startProcess(
      fakeRunner(() => Promise.reject(new Error("boom"))).run,
    );

    await app.dm("1.1", "hello");

    expect(app.say).toHaveBeenCalledTimes(1);
    expect(records()).toEqual([]);
  });

  test("records and removes a channel mention", async () => {
    let during: StoredRecord[] = [];
    const app = startProcess(
      fakeRunner(() => {
        during = records();
        return "done";
      }).run,
    );

    await app.mention("2.1", "<@UBOT> hello");

    expect(during.map((r) => r.ts)).toEqual(["2.1"]);
    expect(records()).toEqual([]);
  });

  test("notes an attachment on a file message and removes its record", async () => {
    let during: StoredRecord[] = [];
    const app = startProcess(
      fakeRunner(() => {
        during = records();
        return "done";
      }).run,
    );

    await app.dm("1.1", "", {
      subtype: "file_share",
      files: [{ name: "notes.txt", mimetype: "text/plain", size: 1 }],
    });

    expect(during[0]?.text).toContain("notes.txt");
    expect(records()).toEqual([]);
  });

  test("removes the record when the user stops the run", async () => {
    const runner = fakeRunner(
      ({ signal }) =>
        new Promise<string>((_, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new RunAbortedError()),
          );
        }),
    );
    const app = startProcess(runner.run);
    const handled = app.dm("1.1", "hello");
    await until(() => runner.calls.length === 1);

    await app.stop();
    await handled;

    expect(records()).toEqual([]);
  });

  test("removes a stopped message even if its run has not ended", async () => {
    const runner = fakeRunner(hang);
    const app = startProcess(runner.run);
    void app.dm("1.1", "hello");
    await until(() => runner.calls.length === 1);

    await app.stop();

    await until(() => records().length === 0);
  });

  test("records nothing for a sender who is not a member", async () => {
    const membershipRef = createAgentSlackMembershipRef();
    membershipRef.set({ restrict: true, emails: ["sam@example.com"] });
    const runner = fakeRunner(() => "done");
    const app = startProcess(runner.run, { membershipRef });

    await app.dm("1.1", "hello");

    expect(runner.calls).toEqual([]);
    expect(records()).toEqual([]);
  });

  test("records nothing while the account is paused", async () => {
    const accountStatusRef = createAgentAccountStatusRef();
    accountStatusRef.set("suspended");
    const app = startProcess(fakeRunner(() => "done").run, {
      accountStatusRef,
    });

    await app.dm("1.1", "hello");

    expect(records()).toEqual([]);
  });

  test("handles the message when the record cannot be written", async () => {
    const runner = fakeRunner(() => "done");
    // A directory where the file should be: every read and write fails.
    mkdirSync(join(dir, "blocked"));
    const app = startProcess(runner.run, { file: join(dir, "blocked") });

    await app.dm("1.1", "hello");

    expect(runner.calls).toHaveLength(1);
    expect(app.client.chat.appendStream).toHaveBeenCalled();
  });

  test("handles the message when the record file is corrupt", async () => {
    mkdirSync(join(dir, "state"));
    writeFileSync(recordFile, "{not json");
    const runner = fakeRunner(() => "done");
    const app = startProcess(runner.run);

    await app.nudge();
    await app.dm("1.1", "hello");

    expect(runner.calls).toHaveLength(1);
    expect(records()).toEqual([]);
  });

  test("keeps every record when messages arrive together", async () => {
    const runner = fakeRunner(hang);
    const app = startProcess(runner.run);

    for (let i = 1; i <= 10; i++) void app.dm(`1.${i}`, `message ${i}`);

    await until(() => runner.calls.length === 10);
    expect(records()).toHaveLength(10);
  });

  test("does not run a redelivery of a message still being handled", async () => {
    const runner = fakeRunner(hang);
    const app = startProcess(runner.run);
    void app.dm("1.1", "hello");
    await until(() => runner.calls.length === 1);

    await app.dm("1.1", "hello");

    expect(runner.calls).toHaveLength(1);
    expect(app.client.chat.startStream).toHaveBeenCalledTimes(1);
  });

  test("keeps the record and posts no error when the run fails while stopping", async () => {
    let stopping = false;
    const app = startProcess(
      fakeRunner(() => {
        stopping = true;
        return Promise.reject(new Error("killed"));
      }).run,
      { isStopping: () => stopping },
    );

    await app.dm("1.1", "hello");

    expect(app.say).not.toHaveBeenCalled();
    expect(records()).toHaveLength(1);
  });

  test("keeps the record when neither the reply nor the error can be posted", async () => {
    const app = startProcess(fakeRunner(() => "done").run);
    app.client.chat.appendStream.mockRejectedValue(new Error("no stream"));
    app.say.mockRejectedValue(new Error("channel_not_found"));

    await app.dm("1.1", "hello");

    expect(records()).toHaveLength(1);
  });
});

// ─── Nudging ──────────────────────────────────────────────────────────────────

describe("nudging interrupted threads at startup", () => {
  /** The real Claude runner over a fake CLI; returns each spawn's argv. */
  function claudeRunner(reply: string) {
    const spawned: string[][] = [];
    const stream = (text: string) => new Response(text).body as ReadableStream;
    const spawn = (argv: string[]) => {
      spawned.push(argv);
      const line = JSON.stringify({
        type: "result",
        subtype: "success",
        result: reply,
        session_id: "sess-new",
        is_error: false,
      });
      return {
        stdout: stream(`${line}\n`),
        stderr: stream(""),
        exited: Promise.resolve(0),
        kill: () => {},
      };
    };
    const sessions = createFileSessionStore(join(dir, "sessions.json"));
    const run = createRunClaude(
      spawn as unknown as typeof Bun.spawn,
      sessions,
      "claude-test-model",
      dir,
    );
    return { run, spawned, sessions };
  }

  test("resumes the thread's saved session and replies in the thread", async () => {
    await interrupt(["1.1", "water the plants"]);
    const runner = claudeRunner("Watered.");
    await runner.sessions.set(threadKey("D1", "1.0"), "sess-saved");
    const app = startProcess(runner.run);

    await app.nudge();

    expect(runner.spawned).toHaveLength(1);
    expect(runner.spawned[0]).toContain("sess-saved");
    expect(app.client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "D1",
        thread_ts: "1.0",
        text: "Watered.",
      }),
    );
    expect(records()).toEqual([]);
  });

  test("starts a new session when none was saved", async () => {
    await interrupt(["1.1", "water the plants"]);
    const runner = claudeRunner("Watered.");
    const app = startProcess(runner.run);

    await app.nudge();

    expect(runner.spawned).toHaveLength(1);
    expect(runner.spawned[0]).not.toContain("--resume");
    expect(runner.spawned[0]).not.toContain("-r");
    expect(await runner.sessions.get(threadKey("D1", "1.0"))).toBe("sess-new");
  });

  test("sends one nudge per thread, listing its messages in order", async () => {
    await interrupt(["1.2", "and feed the cat"], ["1.1", "water the plants"]);
    const runner = fakeRunner(() => "done");
    const app = startProcess(runner.run);

    await app.nudge();

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.prompt).toBe(
      `${RESTART_NUDGE_TEXT}\n\n${SENDER_LINE}water the plants\n${SENDER_LINE}and feed the cat`,
    );
    expect(runner.calls[0]?.sessionKey).toBe("D1:1.0");
    expect(runner.calls[0]?.env).toEqual({
      SLACK_CHANNEL_ID: "D1",
      SLACK_THREAD_TS: "1.0",
    });
  });

  test("nudges each interrupted thread on its own session with its own messages", async () => {
    const first = fakeRunner(hang);
    const killed = startProcess(first.run);
    void killed.dm("1.1", "water the plants", { thread_ts: "1.0" });
    void killed.dm("2.1", "book the dentist", { thread_ts: "2.0" });
    await until(() => records().length === 2);
    await until(() => first.calls.length === 2);
    const runner = fakeRunner((call) => `reply for ${call.sessionKey}`);
    const app = startProcess(runner.run);

    await app.nudge();

    expect(runner.calls).toHaveLength(2);
    const byKey = new Map(runner.calls.map((c) => [c.sessionKey, c]));
    expect(byKey.get("D1:1.0")?.prompt).toBe(
      `${RESTART_NUDGE_TEXT}\n\n${SENDER_LINE}water the plants`,
    );
    expect(byKey.get("D1:2.0")?.prompt).toBe(
      `${RESTART_NUDGE_TEXT}\n\n${SENDER_LINE}book the dentist`,
    );
    expect(app.client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "D1",
        thread_ts: "1.0",
        text: "reply for D1:1.0",
      }),
    );
    expect(app.client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "D1",
        thread_ts: "2.0",
        text: "reply for D1:2.0",
      }),
    );
    expect(records()).toEqual([]);
  });

  test("nudges a mention thread on its own session key", async () => {
    const first = fakeRunner(hang);
    void startProcess(first.run).mention("2.1", "<@UBOT> hello");
    await until(() => first.calls.length === 1);
    const runner = fakeRunner(() => "Hi.");
    const app = startProcess(runner.run);

    await app.nudge();

    expect(runner.calls[0]?.sessionKey).toBe("C1:2.1");
    expect(app.client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "C1", thread_ts: "2.1" }),
    );
  });

  test("nudges a mention inside an existing thread back to that thread", async () => {
    const first = fakeRunner(hang);
    void startProcess(first.run).mention("2.5", "<@UBOT> hi", "2.0");
    await until(() => first.calls.length === 1);
    const runner = fakeRunner(() => "Hi.");
    const app = startProcess(runner.run);

    await app.nudge();

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.sessionKey).toBe("C1:2.0");
    expect(runner.calls[0]?.env).toEqual({
      SLACK_CHANNEL_ID: "C1",
      SLACK_THREAD_TS: "2.0",
    });
    expect(app.client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "C1", thread_ts: "2.0", text: "Hi." }),
    );
    expect(records()).toEqual([]);
  });

  test("posts nothing at all for a [silent] reply, in a DM too", async () => {
    await interrupt(["1.1", "water the plants"]);
    const app = startProcess(fakeRunner(() => "[silent]").run);

    await app.nudge();

    expect(app.client.chat.postMessage).not.toHaveBeenCalled();
    expect(app.client.chat.startStream).not.toHaveBeenCalled();
    expect(app.client.chat.appendStream).not.toHaveBeenCalled();
    expect(app.client.agents.sessions.setStatus).not.toHaveBeenCalled();
    expect(app.client.reactions.add).not.toHaveBeenCalled();
    expect(records()).toEqual([]);
  });

  test("posts the error in the thread when the nudge run fails", async () => {
    await interrupt(["1.1", "water the plants"]);
    const app = startProcess(
      fakeRunner(() => Promise.reject(new Error("boom"))).run,
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    let results: string[];
    try {
      await app.nudge();
      results = log.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("[recovery] source=slack"));
    } finally {
      log.mockRestore();
    }

    expect(app.client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "D1", thread_ts: "1.0" }),
    );
    // Answered with the error, but the work itself did not finish.
    expect(results.at(-1)).toBe(
      "[recovery] source=slack item=D1/1.0 attempt=1 result=interrupted_again",
    );
    expect(records()).toEqual([]);
  });

  test("does not nudge a message the current process is handling", async () => {
    await interrupt(["1.1", "water the plants"]);
    const runner = fakeRunner(({ prompt }) =>
      prompt.startsWith(RESTART_NUDGE_TEXT) ? "done" : hang(),
    );
    const app = startProcess(runner.run);
    void app.dm("1.2", "feed the cat", { thread_ts: "1.0" });
    await until(() => runner.calls.length === 1);

    await app.nudge();

    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1]?.prompt).not.toContain("feed the cat");
    expect(records().map((r) => r.ts)).toEqual(["1.2"]);
  });

  test("nudges once per process", async () => {
    await interrupt(["1.1", "water the plants"]);
    const runner = fakeRunner(hang);
    const app = startProcess(runner.run);

    void app.nudge();
    void app.nudge();
    await until(() => runner.calls.length === 1);
    await app.nudge();

    expect(runner.calls).toHaveLength(1);
  });

  test("marks records before the run, so a second restart does not nudge again", async () => {
    await interrupt(["1.1", "water the plants"]);
    const second = fakeRunner(hang);
    void startProcess(second.run).nudge();
    await until(() => second.calls.length === 1);
    expect(records().map((r) => r.nudged)).toEqual([true]);

    const third = fakeRunner(() => "done");
    await startProcess(third.run).nudge();

    expect(third.calls).toEqual([]);
  });

  test("does not run a redelivery of a recorded message", async () => {
    await interrupt(["1.1", "water the plants"]);
    const runner = fakeRunner(hang);
    const app = startProcess(runner.run);

    await app.dm("1.1", "water the plants", { thread_ts: "1.0" });
    expect(runner.calls).toEqual([]);

    void app.nudge();
    await until(() => runner.calls.length === 1);
    await app.dm("1.1", "water the plants", { thread_ts: "1.0" });

    expect(runner.calls).toHaveLength(1);
    expect(app.client.chat.startStream).not.toHaveBeenCalled();
  });

  test("does not run a redelivery of a recorded channel mention", async () => {
    const first = fakeRunner(hang);
    void startProcess(first.run).mention("2.1", "<@UBOT> hello");
    await until(() => first.calls.length === 1);
    const runner = fakeRunner(hang);
    const app = startProcess(runner.run);

    await app.mention("2.1", "<@UBOT> hello");
    expect(runner.calls).toEqual([]);
    expect(app.client.chat.startStream).not.toHaveBeenCalled();

    void app.nudge();
    await until(() => runner.calls.length === 1);
    await app.mention("2.1", "<@UBOT> hello");

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.sessionKey).toBe("C1:2.1");
    expect(app.client.chat.startStream).not.toHaveBeenCalled();
  });

  test("keeps records and nudges nothing while stopping", async () => {
    await interrupt(["1.1", "water the plants"]);
    const runner = fakeRunner(() => "done");

    await startProcess(runner.run, { isStopping: () => true }).nudge();

    expect(runner.calls).toEqual([]);
    expect(records()[0]?.nudged).toBeUndefined();
  });

  test("keeps records and nudges nothing while the account is paused", async () => {
    await interrupt(["1.1", "water the plants"]);
    const accountStatusRef = createAgentAccountStatusRef();
    accountStatusRef.set("suspended");
    const runner = fakeRunner(() => "done");
    const app = startProcess(runner.run, { accountStatusRef });

    await app.nudge();

    expect(runner.calls).toEqual([]);
    expect(app.client.chat.postMessage).not.toHaveBeenCalled();
    expect(records()[0]?.nudged).toBeUndefined();
  });

  test("drops the records of a sender who is no longer a member", async () => {
    await interrupt(["1.1", "water the plants"]);
    const membershipRef = createAgentSlackMembershipRef();
    membershipRef.set({ restrict: true, emails: ["sam@example.com"] });
    const runner = fakeRunner(() => "done");

    await startProcess(runner.run, { membershipRef }).nudge();

    expect(runner.calls).toEqual([]);
    expect(records()).toEqual([]);
  });

  test("drops records older than seven days", async () => {
    await interrupt(["1.1", "water the plants"]);
    const runner = fakeRunner(() => "done");
    const eightDaysOn = () => new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);

    await startProcess(runner.run, { now: eightDaysOn }).nudge();

    expect(runner.calls).toEqual([]);
    expect(records()).toEqual([]);
  });
});
