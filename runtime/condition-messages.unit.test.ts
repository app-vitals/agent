import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { WebClient } from "@slack/web-api";
import { createConditionList } from "./agent-conditions.ts";
import { RunError } from "./agent-run/types.ts";
import {
  type ConditionMessagesOptions,
  createConditionMessages,
  type RestoredCondition,
  startConditionMessages,
  withCarriedConditions,
} from "./condition-messages.ts";
import { createModelLoginWatch } from "./model-login.ts";

const MINUTE = 60_000;
const LINKS = {
  modelLogin: "https://admin.example/admin/agents/a1/connections#model-sign-in",
  githubLogin:
    "https://admin.example/admin/agents/a1/connections#github-connection",
};

interface Sent {
  channel: string;
  text: string;
}

function setup(opts: Partial<ConditionMessagesOptions> = {}) {
  let now = Date.parse("2026-01-01T00:00:00Z");
  const clock = { now: () => new Date(now) };
  const sent: Sent[] = [];
  const env: Record<string, string | undefined> = {
    SLACK_ALERT_CHANNEL: "C-alerts",
    SLACK_OWNER_USER: "U-owner",
  };
  const state = { slackUp: true, fail: false };
  const slack = {
    conversations: {
      open: async ({ users }: { users: string }) => ({
        channel: { id: `D-${users}` },
      }),
    },
    chat: {
      postMessage: async (message: Sent) => {
        if (state.fail) throw new Error("slack_down");
        sent.push(message);
        return {};
      },
    },
  } as unknown as WebClient;
  const messages = createConditionMessages({
    clock,
    getSlack: () => (state.slackUp ? slack : undefined),
    getEnv: () => env,
    getFixLinks: () => LINKS,
    ...opts,
  });
  const list = createConditionList({ clock, onEnd: messages.ended });
  list.onChange((current) => messages.sync(current));
  return {
    env,
    state,
    sent,
    messages,
    list,
    texts: () => sent.map((m) => m.text),
    advance: (ms: number) => {
      now += ms;
    },
    async tick() {
      messages.sync(list.list());
      await messages.idle();
    },
    fail(runtime: "claude" | "codex" = "claude") {
      list.start({
        type: "model-login-rejected",
        pauses: "all",
        runtime,
        reason: "raw provider error sk-secret-123",
      });
    },
    work(runtime: "claude" | "codex" = "claude") {
      list.end("model-login-rejected", runtime);
    },
  };
}

const github = (type: string) => ({
  type,
  pauses: "loop" as const,
  reason: "token ghp_secret rejected",
});

const CLAUDE_REJECTED = `The Claude login was rejected. Scheduled runs are paused until it is replaced or works again. Fix it: ${LINKS.modelLogin}`;
const CLAUDE_WORKS =
  "The Claude login works again. Scheduled runs have resumed.";

const CLAUDE_REPLACED =
  "The Claude login was replaced. Scheduled runs have resumed and will show whether it works.";

let logged: string[] = [];
const original = {
  log: console.log,
  warn: console.warn,
  error: console.error,
};
beforeEach(() => {
  logged = [];
  const capture = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
});
afterEach(() => {
  Object.assign(console, original);
});

describe("who receives the message", () => {
  it("posts to the alert channel when set", async () => {
    const t = setup();
    t.fail();
    await t.messages.idle();
    expect(t.sent).toEqual([{ channel: "C-alerts", text: CLAUDE_REJECTED }]);
  });

  it("DMs the owner when there is no channel", async () => {
    const t = setup();
    t.env.SLACK_ALERT_CHANNEL = undefined;
    t.fail();
    await t.messages.idle();
    expect(t.sent).toEqual([{ channel: "D-U-owner", text: CLAUDE_REJECTED }]);
  });

  it("sends nothing with neither, and no recovery without a start", async () => {
    const t = setup();
    t.env.SLACK_ALERT_CHANNEL = "";
    t.env.SLACK_OWNER_USER = undefined;
    t.fail();
    await t.tick();
    t.work();
    await t.tick();
    expect(t.sent).toEqual([]);
  });

  it("sends once Slack is up", async () => {
    const t = setup();
    t.state.slackUp = false;
    t.fail();
    await t.tick();
    expect(t.sent).toEqual([]);
    t.state.slackUp = true;
    await t.tick();
    await t.tick();
    expect(t.texts()).toEqual([CLAUDE_REJECTED]);
  });

  it("logs a Slack failure once and does not retry", async () => {
    const t = setup();
    t.state.fail = true;
    t.fail();
    await t.tick();
    t.state.fail = false;
    await t.tick();
    expect(t.sent).toEqual([]);
    expect(logged.filter((l) => l.includes("slack_down"))).toHaveLength(1);
  });
});

describe("wording", () => {
  const messageFor = async (
    type: string,
    opts: Partial<ConditionMessagesOptions> = {},
  ) => {
    const t = setup(opts);
    t.list.start(github(type));
    await t.messages.idle();
    t.list.end(type);
    await t.messages.idle();
    return t.texts();
  };

  it("names a rejected GitHub login and links to the fix", async () => {
    expect(await messageFor("github-login-rejected")).toEqual([
      `The GitHub login was rejected. The loop is paused until it is replaced or works again. Fix it: ${LINKS.githubLogin}`,
      "The GitHub login works again. The loop has resumed.",
    ]);
  });

  it("names a missing GitHub login", async () => {
    expect(await messageFor("github-login-missing")).toEqual([
      `No GitHub login is available to the agent. The loop is paused until one is. Fix it: ${LINKS.githubLogin}`,
      "A GitHub login is available again. The loop has resumed.",
    ]);
  });

  it("names the Codex login", async () => {
    const t = setup();
    t.fail("codex");
    await t.messages.idle();
    t.work("codex");
    await t.messages.idle();
    expect(t.texts()).toEqual([
      CLAUDE_REJECTED.replace("Claude", "Codex"),
      CLAUDE_WORKS.replace("Claude", "Codex"),
    ]);
  });

  it("points at the settings page without a link", async () => {
    const t = setup({ getFixLinks: () => undefined });
    t.fail();
    await t.messages.idle();
    expect(t.texts()[0]).toEndWith(
      "Fix it on the agent's settings page in the admin console.",
    );
  });

  it("never includes the condition's reason", async () => {
    const t = setup();
    t.fail();
    t.list.start(github("github-login-rejected"));
    await t.messages.idle();
    expect(t.texts().join(" ")).not.toContain("secret");
  });

  it("does not claim everything resumed while another login is broken", async () => {
    const t = setup();
    t.fail();
    t.list.start(github("github-login-rejected"));
    t.work();
    await t.messages.idle();
    expect(t.texts().at(-1)).toBe(
      "The Claude login works again. Still paused: the loop (the GitHub login was rejected).",
    );
  });

  it("sends nothing for a rate limit or an unknown type", async () => {
    const t = setup();
    t.list.start({
      ...github("github-rate-limit"),
      endsAt: new Date("2027-01-01T00:00:00Z"),
    });
    t.list.start(github("something-else"));
    await t.tick();
    t.list.end("github-rate-limit");
    await t.tick();
    expect(t.sent).toEqual([]);
  });
});

describe("repeats", () => {
  it("sends one message at the start and one at the end", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) {
      t.fail();
      t.advance(5 * MINUTE);
      await t.tick();
    }
    t.work();
    t.work();
    await t.tick();
    expect(t.texts()).toEqual([CLAUDE_REJECTED, CLAUDE_WORKS]);
  });

  it("stays quiet on a re-failure within ten minutes, then reports one that lasts", async () => {
    const t = setup();
    t.fail();
    t.work();
    t.advance(5 * MINUTE);
    t.fail();
    await t.tick();
    expect(t.sent).toHaveLength(2);
    t.advance(5 * MINUTE);
    await t.tick();
    await t.tick();
    expect(t.texts()).toEqual([CLAUDE_REJECTED, CLAUDE_WORKS, CLAUDE_REJECTED]);
  });

  it("stays quiet through sustained flapping", async () => {
    const t = setup();
    for (let i = 0; i < 20; i++) {
      t.fail();
      await t.tick();
      t.advance(MINUTE);
      t.work();
      await t.tick();
      t.advance(MINUTE);
    }
    expect(t.texts()).toEqual([CLAUDE_REJECTED, CLAUDE_WORKS]);
  });
});

/** The messages behind the real login watch, wired as in boot.ts. */
function setupSwitch() {
  const t = setup();
  const env: Record<string, string> = { ANTHROPIC_API_KEY: "bad" };
  const watch = createModelLoginWatch({
    conditions: t.list,
    getEnv: () => env,
    onLoginReplaced: t.messages.loginReplaced,
  });
  return {
    ...t,
    loginEnv: env,
    reject: (runtime: "claude" | "codex") =>
      watch
        .watch(runtime, async () => {
          throw new RunError("run failed", 401, "detail", undefined);
        })("hello")
        .catch(() => {}),
    succeed: (runtime: "claude" | "codex") =>
      watch.watch(runtime, async () => ({ result: "ok" }))("hello"),
    /** What boot.ts does after a config sync. */
    async sync(runtime: "claude" | "codex") {
      t.messages.runtimeInUse(runtime);
      watch.onConfigSync(runtime);
      await t.tick();
    },
  };
}

describe("after the login was replaced", () => {
  it("says it was replaced, and nothing more once a run succeeds", async () => {
    const t = setupSwitch();
    await t.reject("claude");
    t.loginEnv.ANTHROPIC_API_KEY = "new";
    await t.sync("claude");
    await t.succeed("claude");
    await t.sync("claude");
    expect(t.texts()).toEqual([CLAUDE_REJECTED, CLAUDE_REPLACED]);
  });

  it("announces at once that the new login is rejected too", async () => {
    const t = setupSwitch();
    await t.reject("claude");
    t.loginEnv.ANTHROPIC_API_KEY = "also bad";
    await t.sync("claude");
    t.advance(MINUTE);
    await t.reject("claude");
    await t.tick();
    expect(t.texts()).toEqual([
      CLAUDE_REJECTED,
      CLAUDE_REPLACED,
      CLAUDE_REJECTED,
    ]);
    await t.succeed("claude");
    await t.tick();
    expect(t.texts().at(-1)).toBe(CLAUDE_WORKS);
  });

  it("does the same when the message had to wait for Slack", async () => {
    const t = setupSwitch();
    await t.reject("claude");
    await t.tick();
    t.state.slackUp = false;
    t.loginEnv.ANTHROPIC_API_KEY = "also bad";
    await t.sync("claude");
    t.state.slackUp = true;
    await t.tick();
    await t.reject("claude");
    await t.tick();
    expect(t.texts()).toEqual([
      CLAUDE_REJECTED,
      CLAUDE_REPLACED,
      CLAUDE_REJECTED,
    ]);
  });

  it("does not hold back a bad login that replaced a working one", async () => {
    const t = setupSwitch();
    await t.reject("claude");
    await t.succeed("claude");
    t.loginEnv.ANTHROPIC_API_KEY = "bad again";
    await t.sync("claude");
    await t.reject("claude");
    await t.tick();
    expect(t.texts()).toEqual([CLAUDE_REJECTED, CLAUDE_WORKS, CLAUDE_REJECTED]);
  });

  it("names what is still paused", async () => {
    const t = setupSwitch();
    await t.reject("claude");
    t.list.start(github("github-login-rejected"));
    t.loginEnv.ANTHROPIC_API_KEY = "new";
    await t.sync("claude");
    expect(t.texts().at(-1)).toBe(
      "The Claude login was replaced. Still paused: the loop (the GitHub login was rejected).",
    );
  });
});

describe("after a live switch to another runtime", () => {
  const CLAUDE_UNUSED =
    "The agent no longer uses the Claude login. Scheduled runs have resumed.";

  it("says once that the rejected login is no longer used", async () => {
    const t = setupSwitch();
    await t.sync("claude");
    await t.reject("claude");
    await t.sync("claude");
    expect(t.texts()).toEqual([CLAUDE_REJECTED]);
    await t.sync("codex");
    await t.sync("codex");
    expect(t.texts()).toEqual([CLAUDE_REJECTED, CLAUDE_UNUSED]);
    expect(t.list.list()).toEqual([]);
  });

  it("announces the login again when it still fails after a switch back", async () => {
    const t = setupSwitch();
    await t.reject("claude");
    await t.sync("codex");
    t.advance(10 * MINUTE);
    await t.sync("claude");
    expect(t.sent).toHaveLength(2);
    await t.reject("claude");
    await t.sync("claude");
    expect(t.texts()).toEqual([
      CLAUDE_REJECTED,
      CLAUDE_UNUSED,
      CLAUDE_REJECTED,
    ]);
  });

  it("says the login was replaced when the switch back also changed it", async () => {
    const t = setupSwitch();
    await t.sync("codex");
    await t.reject("claude");
    t.loginEnv.ANTHROPIC_API_KEY = "good";
    await t.sync("claude");
    expect(t.texts()).toEqual([CLAUDE_REJECTED, CLAUDE_REPLACED]);
  });
});

describe("after a restart", () => {
  const restored: RestoredCondition = {
    type: "model-login-rejected",
    runtime: "claude",
    startedAt: new Date("2025-12-31T00:00:00Z"),
  };
  const restore = async () => [restored];

  it("carries the last reported condition without a message", async () => {
    const t = setup({ restore });
    await t.tick();
    await t.tick();
    expect(t.sent).toEqual([]);
    expect(t.messages.carried()).toMatchObject([
      { type: restored.type, runtime: "claude", pauses: "all" },
    ]);
  });

  it("stays quiet when the carried condition starts again", async () => {
    const t = setup({ restore });
    t.fail();
    await t.tick();
    expect(t.sent).toEqual([]);
    expect(t.messages.carried()).toEqual([]);
    t.work();
    await t.messages.idle();
    expect(t.texts()).toEqual([CLAUDE_WORKS]);
  });

  it("ends a carried condition on an explicit end, once", async () => {
    const t = setup({ restore });
    t.work("codex");
    await t.tick();
    expect(t.sent).toEqual([]);
    t.work();
    t.work();
    await t.tick();
    expect(t.texts()).toEqual([CLAUDE_WORKS]);
    expect(t.messages.carried()).toEqual([]);
  });

  it("keeps a recovery that happens before Slack is up, and sends it once", async () => {
    const t = setup({ restore });
    t.state.slackUp = false;
    t.work();
    await t.tick();
    expect(t.sent).toEqual([]);
    t.state.slackUp = true;
    await t.tick();
    await t.tick();
    expect(t.texts()).toEqual([CLAUDE_WORKS]);
  });

  it("ends a carried condition once the agent uses another runtime", async () => {
    const t = setup({ restore });
    t.state.slackUp = false;
    t.messages.runtimeInUse("codex");
    await t.tick();
    expect(t.messages.carried()).toEqual([]);
    t.state.slackUp = true;
    await t.tick();
    t.messages.runtimeInUse("codex");
    await t.tick();
    expect(t.texts()).toEqual([
      "The agent no longer uses the Claude login. Scheduled runs have resumed.",
    ]);
  });

  it("keeps a carried condition of the runtime in use, or of none", async () => {
    const t = setup({
      restore: async () => [
        restored,
        { type: "github-login-missing", startedAt: restored.startedAt },
      ],
    });
    t.messages.runtimeInUse("claude");
    await t.tick();
    expect(t.sent).toEqual([]);
    expect(t.messages.carried()).toHaveLength(2);
    t.messages.runtimeInUse("codex");
    await t.messages.idle();
    expect(t.texts()).toEqual([
      "The agent no longer uses the Claude login. Still paused: the loop (no GitHub login is available).",
    ]);
  });

  it("says a login works again after it was unused and failed anew", async () => {
    const t = setup({ restore });
    t.messages.runtimeInUse("codex");
    await t.messages.idle();
    t.advance(10 * MINUTE);
    t.messages.runtimeInUse("claude");
    t.fail();
    t.work();
    await t.messages.idle();
    expect(t.texts().slice(1)).toEqual([CLAUDE_REJECTED, CLAUDE_WORKS]);
  });

  it("handles events that arrive before the restore finishes, in order", async () => {
    const pending = Promise.withResolvers<RestoredCondition[]>();
    const t = setup({ restore: () => pending.promise });
    t.fail();
    t.work();
    expect(t.sent).toEqual([]);
    pending.resolve([restored]);
    await t.messages.idle();
    expect(t.texts()).toEqual([CLAUDE_WORKS]);
  });

  it("ignores a condition whose end time passed, and a rate limit", async () => {
    const t = setup({
      restore: async () => [
        { ...restored, endsAt: new Date("2025-01-01T00:00:00Z") },
        { type: "github-rate-limit", startedAt: restored.startedAt },
      ],
    });
    await t.tick();
    expect(t.messages.carried()).toEqual([]);
  });

  it("allows one repeat, logged once, when they cannot be read", async () => {
    const t = setup({
      restore: async () => {
        throw new Error("GET returned 500");
      },
    });
    t.fail();
    await t.tick();
    expect(t.texts()).toEqual([CLAUDE_REJECTED]);
    expect(logged.filter((l) => l.includes("GET returned 500"))).toHaveLength(
      1,
    );
  });

  it("reports wait for the restore and include carried conditions", async () => {
    const pending = Promise.withResolvers<RestoredCondition[]>();
    const t = setup({ restore: () => pending.promise });
    const reports: string[][] = [];
    const reporter = withCarriedConditions(
      { report: async (c) => void reports.push(c.map((x) => x.type)) },
      t.messages,
    );
    const done = reporter.report([]);
    await Bun.sleep(5);
    expect(reports).toEqual([]);
    pending.resolve([restored]);
    await done;
    t.work();
    await reporter.report([]);
    expect(reports).toEqual([["model-login-rejected"], []]);
  });
});

describe("startConditionMessages", () => {
  it("sends on change and on the timer, until stopped", async () => {
    const t = setup();
    const list = createConditionList({ clock: { now: () => new Date(0) } });
    let tick = () => {};
    const stop = startConditionMessages(t.messages, list, {
      setIntervalFn: ((fn: () => void) => {
        tick = fn;
        return 0;
      }) as unknown as typeof setInterval,
    });
    t.state.slackUp = false;
    list.start(github("github-login-missing"));
    await t.messages.idle();
    t.state.slackUp = true;
    tick();
    await t.messages.idle();
    stop();
    list.end("github-login-missing");
    await t.messages.idle();
    expect(t.sent).toHaveLength(1);
  });
});
