import { describe, expect, it, spyOn } from "bun:test";
import { createConditionList } from "./agent-conditions.ts";
import { RunError, type RunResult } from "./agent-run/types.ts";
import type { DispatchableRunner } from "./dispatching-runner.ts";
import { createModelLoginWatch } from "./model-login.ts";

spyOn(console, "log").mockImplementation(() => {});
spyOn(console, "warn").mockImplementation(() => {});

const failure = (status?: number) =>
  new RunError("run failed", status, "detail", undefined);
const OK: RunResult = { result: "ok" };

function setup(env: Record<string, string | undefined> = {}) {
  const conditions = createConditionList({
    clock: { now: () => new Date("2026-01-05T00:00:00.000Z") },
  });
  const watch = createModelLoginWatch({ conditions, getEnv: () => env });
  const runner =
    (outcome: () => RunResult | Promise<RunResult>): DispatchableRunner =>
    async () =>
      outcome();
  const run = (
    runtime: "claude" | "codex",
    outcome: () => RunResult | Promise<RunResult>,
  ) => watch.watch(runtime, runner(outcome))("hello");
  const reject = (runtime: "claude" | "codex") =>
    run(runtime, () => {
      throw failure(401);
    }).catch(() => {});
  const paused = () => conditions.list().map((c) => c.runtime);
  return { env, conditions, watch, run, reject, paused };
}

describe("createModelLoginWatch", () => {
  it("a 401 starts a condition for the runtime used and still rejects the caller", async () => {
    const h = setup();
    const err = failure(401);
    await expect(
      h.run("codex", () => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(h.conditions.list()).toMatchObject([
      { type: "model-login-rejected", pauses: "all", runtime: "codex" },
    ]);
  });

  it("nothing but a 401 starts it", async () => {
    const h = setup();
    for (const err of [
      ...[400, 403, 429, 500, 529, undefined].map(failure),
      new Error("status 401"),
    ]) {
      await h
        .run("claude", () => {
          throw err;
        })
        .catch(() => {});
    }
    expect(h.paused()).toEqual([]);
  });

  it("a successful run ends only its own runtime's condition", async () => {
    const h = setup();
    await h.reject("claude");
    await h.reject("codex");
    await h.run("claude", () => OK);
    expect(h.paused()).toEqual(["codex"]);
  });

  it("a stream that ended without a result is not a success", async () => {
    const h = setup();
    await h.reject("claude");
    await h.run("claude", () => ({ result: "", streamIncomplete: true }));
    expect(h.paused()).toEqual(["claude"]);
  });

  it.each([
    ["claude", "CLAUDE_CODE_OAUTH_TOKEN"],
    ["claude", "ANTHROPIC_API_KEY"],
    ["claude", "ANTHROPIC_AUTH_TOKEN"],
    ["claude", "ANTHROPIC_BASE_URL"],
    ["codex", "CODEX_API_KEY"],
  ] as const)(
    "a config sync ends the %s condition when %s changed",
    async (runtime, key) => {
      const h = setup({ [key]: "old" });
      await h.reject(runtime);
      h.watch.onConfigSync(runtime);
      h.env.UNRELATED = "changed";
      h.env[runtime === "claude" ? "CODEX_API_KEY" : "ANTHROPIC_API_KEY"] =
        "other runtime";
      h.watch.onConfigSync(runtime);
      expect(h.paused()).toEqual([runtime]);
      h.env[key] = "new";
      h.watch.onConfigSync(runtime);
      expect(h.paused()).toEqual([]);
    },
  );

  it("a config sync ends the condition of a runtime no longer in use, until it fails again", async () => {
    const h = setup({ ANTHROPIC_API_KEY: "bad" });
    await h.reject("claude");
    await h.reject("codex");
    h.watch.onConfigSync("codex");
    expect(h.paused()).toEqual(["codex"]);
    h.watch.onConfigSync("claude");
    expect(h.paused()).toEqual([]);
    await h.reject("claude");
    h.watch.onConfigSync("claude");
    expect(h.paused()).toEqual(["claude"]);
  });

  it("a run that started with the old login neither pauses nor resumes the new one", async () => {
    const h = setup({ ANTHROPIC_API_KEY: "old" });
    const oldFails = Promise.withResolvers<RunResult>();
    const oldWorks = Promise.withResolvers<RunResult>();
    const failing = h.run("claude", () => oldFails.promise).catch(() => {});
    const working = h.run("claude", () => oldWorks.promise);
    h.env.ANTHROPIC_API_KEY = "new";
    h.watch.onConfigSync("claude");
    oldFails.reject(failure(401));
    await failing;
    expect(h.paused()).toEqual([]);
    await h.reject("claude");
    oldWorks.resolve(OK);
    await working;
    expect(h.paused()).toEqual(["claude"]);
  });

  it("counts the model runs it started", async () => {
    const h = setup();
    await h.run("claude", () => OK);
    await h.reject("codex");
    expect(h.watch.runsStarted()).toBe(2);
  });
});
