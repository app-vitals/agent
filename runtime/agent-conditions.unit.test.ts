import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  type AgentCondition,
  type ConditionList,
  createConditionList,
  createScheduledRunGate,
  type StartConditionInput,
} from "./agent-conditions.ts";
import type { RuntimeKind } from "./agent-run/types.ts";
import type { CronRunReporter } from "./cron-run-reporter.ts";

const T0 = Date.parse("2026-01-05T00:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function movableClock() {
  let ms = T0;
  return {
    now: () => new Date(ms),
    set: (offset: number) => {
      ms = T0 + offset;
    },
  };
}

const LOGIN: StartConditionInput = {
  type: "login-problem",
  pauses: "all",
  runtime: "claude",
  reason: "The login was rejected.",
};
const LOOP_ONLY: StartConditionInput = {
  type: "source-host-problem",
  pauses: "loop",
  reason: "The source host is unavailable.",
};

const spies = [
  spyOn(console, "log"),
  spyOn(console, "warn"),
  spyOn(console, "error"),
];
beforeEach(() => {
  for (const s of spies) s.mockImplementation(() => {});
});
afterEach(() => {
  for (const s of spies) s.mockReset();
});

const claudeJob = { dispatch: "generic", runtime: "claude" } as const;
const claudeLoop = { dispatch: "loop", runtime: "claude" } as const;
const codexJob = { dispatch: "generic", runtime: "codex" } as const;

describe("createConditionList", () => {
  it("lists what is current, with its start and end time", () => {
    const clock = movableClock();
    const list = createConditionList({ clock });
    expect(list.list()).toEqual([]);
    const endsAt = new Date(T0 + 10 * MINUTE);
    list.start({ ...LOOP_ONLY, endsAt });
    expect(list.list()).toEqual([
      { ...LOOP_ONLY, startedAt: new Date(T0), endsAt },
    ]);
    list.end(LOOP_ONLY.type);
    expect(list.list()).toEqual([]);
  });

  it("starting a current condition again keeps its start time and updates its end", () => {
    const clock = movableClock();
    const list = createConditionList({ clock });
    list.start({ ...LOOP_ONLY, endsAt: new Date(T0 + 10 * MINUTE) });
    clock.set(5 * MINUTE);
    const later = new Date(T0 + 20 * MINUTE);
    list.start({ ...LOOP_ONLY, endsAt: later });
    expect(list.list()).toEqual([
      { ...LOOP_ONLY, startedAt: new Date(T0), endsAt: later },
    ]);
  });

  it("keeps one condition per type and runtime", () => {
    const list = createConditionList({ clock: movableClock() });
    list.start(LOGIN);
    list.start({ ...LOGIN, runtime: "codex" });
    expect(list.list()).toHaveLength(2);
    list.end(LOGIN.type, "claude");
    expect(list.list().map((c) => c.runtime)).toEqual(["codex"]);
  });

  it("drops a condition at its end time and lets runs start", () => {
    const clock = movableClock();
    const list = createConditionList({ clock });
    list.start({ ...LOOP_ONLY, endsAt: new Date(T0 + 2 * HOUR) });
    // A known end time means no hourly try before it.
    clock.set(90 * MINUTE);
    expect(list.admit(claudeLoop).admitted).toBe(false);
    clock.set(2 * HOUR);
    expect(list.admit(claudeLoop).admitted).toBe(true);
    expect(list.list()).toEqual([]);
  });

  it("treats an invalid end time as none, so the hourly try still applies", () => {
    const clock = movableClock();
    const list = createConditionList({ clock });
    list.start({ ...LOOP_ONLY, endsAt: new Date("not a date") });
    expect(list.list()[0]?.endsAt).toBeUndefined();
    clock.set(HOUR);
    expect(list.admit(claudeLoop).admitted).toBe(true);
  });

  it("a loop condition pauses only the loop; a runtime condition only that runtime", () => {
    const list = createConditionList({ clock: movableClock() });
    list.start(LOOP_ONLY);
    expect(list.admit(claudeLoop).admitted).toBe(false);
    expect(list.admit(claudeJob).admitted).toBe(true);
    list.end(LOOP_ONLY.type);
    for (const [runtime, blocked, free] of [
      ["claude", claudeJob, codexJob],
      ["codex", codexJob, claudeJob],
    ] as const) {
      list.start({ ...LOGIN, runtime });
      expect(list.admit(blocked).admitted).toBe(false);
      expect(list.admit(free).admitted).toBe(true);
      list.end(LOGIN.type, runtime);
    }
  });

  it("lets exactly one run through each hour", () => {
    const clock = movableClock();
    const list = createConditionList({ clock });
    list.start(LOGIN);
    const admittedAt = (offset: number) => {
      clock.set(offset);
      return [list.admit(claudeJob).admitted, list.admit(claudeJob).admitted];
    };
    expect(admittedAt(HOUR - 1)).toEqual([false, false]);
    expect(admittedAt(HOUR)).toEqual([true, false]);
    // The try failed the same way: still the same outage, next try an hour on.
    list.start(LOGIN);
    expect(admittedAt(2 * HOUR - 1)).toEqual([false, false]);
    expect(admittedAt(2 * HOUR)).toEqual([true, false]);
    expect(list.list()[0]?.startedAt).toEqual(new Date(T0));
  });

  it("does not use up one condition's try while another still pauses the run", () => {
    const clock = movableClock();
    const list = createConditionList({ clock });
    list.start(LOGIN);
    clock.set(30 * MINUTE);
    list.start({ ...LOOP_ONLY, endsAt: new Date(T0 + 3 * HOUR) });
    clock.set(HOUR);
    expect(list.admit(claudeLoop).admitted).toBe(false);
    expect(list.admit(claudeJob).admitted).toBe(true);
  });

  it("release() gives back a login try but not another condition's", () => {
    const clock = movableClock();
    const list = createConditionList({ clock });
    list.start(LOGIN);
    clock.set(HOUR);
    list.admit(claudeJob).release();
    expect(list.admit(claudeJob).admitted).toBe(true);
    list.end(LOGIN.type, "claude");

    list.start(LOOP_ONLY);
    clock.set(2 * HOUR);
    list.admit(claudeLoop).release();
    expect(list.admit(claudeLoop).admitted).toBe(false);
  });

  it("hands each outage out for recording once", () => {
    const clock = movableClock();
    const list = createConditionList({ clock });
    const recorded = () => list.admit(claudeJob).toRecord.map((c) => c.type);
    list.start(LOGIN);
    expect(recorded()).toEqual([LOGIN.type]);
    expect(recorded()).toEqual([]);
    list.end(LOGIN.type, "claude");
    list.start(LOGIN);
    expect(recorded()).toEqual([LOGIN.type]);
  });

  it("tells listeners about real changes only, and survives a throwing one", () => {
    const clock = movableClock();
    const list = createConditionList({ clock });
    const seen: number[] = [];
    list.onChange(() => {
      throw new Error("listener failed");
    });
    const stop = list.onChange((current) => seen.push(current.length));
    list.start({ ...LOOP_ONLY, endsAt: new Date(T0 + HOUR) });
    list.start({ ...LOOP_ONLY, endsAt: new Date(T0 + HOUR) });
    list.end("something-else");
    expect(seen).toEqual([1]);
    clock.set(HOUR);
    list.list();
    expect(seen).toEqual([1, 0]);
    stop();
    list.start(LOGIN);
    expect(seen).toEqual([1, 0]);
  });
});

describe("createScheduledRunGate", () => {
  interface Setup {
    conditions?: ConditionList;
    runtime?: () => RuntimeKind;
    reporter?: Partial<CronRunReporter>;
  }
  function setup(opts: Setup = {}) {
    const clock = movableClock();
    const conditions = opts.conditions ?? createConditionList({ clock });
    const ran: string[] = [];
    const skipped: unknown[][] = [];
    const counts: unknown[][] = [];
    let modelRuns = 0;
    const gate = createScheduledRunGate({
      conditions,
      resolveRuntime: opts.runtime ?? (() => "claude"),
      modelRunsStarted: () => modelRuns,
      cronRunReporter: {
        createRun: async () => "run-1",
        skipRun: async (...args) => {
          skipped.push(args);
        },
        ...opts.reporter,
      },
      metrics: { count: (...args) => void counts.push(args) },
      clock,
    });
    const scheduled = (id: string, usesModel = true) =>
      gate({ jobId: id, dispatch: "generic" }, async () => {
        ran.push(id);
        if (usesModel) modelRuns++;
      });
    return { clock, conditions, ran, skipped, counts, gate, scheduled };
  }

  it("records one skipped run and one count for an outage, and starts nothing", async () => {
    const h = setup();
    h.conditions.start(LOGIN);
    for (const id of ["a", "b", "c"]) await h.scheduled(id);
    expect(h.ran).toEqual([]);
    expect(h.skipped).toEqual([
      [
        "a",
        "run-1",
        new Date(T0),
        "condition:paused:login-problem:claude",
        { error: LOGIN.reason },
      ],
    ]);
    expect(h.counts).toEqual([
      [
        "agent_condition_paused",
        1,
        { attributes: { type: "login-problem", runtime: "claude" } },
      ],
    ]);
  });

  it("two runs due at the same moment never both use the hourly try", async () => {
    const h = setup();
    h.conditions.start(LOGIN);
    h.clock.set(HOUR);
    await Promise.all([h.scheduled("a"), h.scheduled("b")]);
    expect(h.ran).toEqual(["a"]);
  });

  it("a try that never reached the model, or threw before it, is not used up", async () => {
    const h = setup();
    h.conditions.start(LOGIN);
    h.clock.set(HOUR);
    await h.scheduled("no-work", false);
    await expect(
      h.gate({ jobId: "broken", dispatch: "generic" }, async () => {
        throw new Error("bad job");
      }),
    ).rejects.toThrow("bad job");
    await h.scheduled("a");
    await h.scheduled("b");
    expect(h.ran).toEqual(["no-work", "a"]);
  });

  it("an error inside the check lets the run go ahead", async () => {
    const broken = setup({
      conditions: {
        ...createConditionList({ clock: movableClock() }),
        admit: () => {
          throw new Error("check failed");
        },
      },
    });
    await broken.scheduled("a");
    expect(broken.ran).toEqual(["a"]);

    const noRuntime = setup({
      runtime: () => {
        throw new Error("no runtime");
      },
    });
    await noRuntime.scheduled("a");
    expect(noRuntime.ran).toEqual(["a"]);
  });

  it("a failing recorder neither throws nor starts the paused run", async () => {
    const h = setup({
      reporter: {
        createRun: async () => {
          throw new Error("admin down");
        },
      },
    });
    h.conditions.start(LOGIN);
    await h.scheduled("a");
    expect(h.ran).toEqual([]);
    expect(h.counts).toHaveLength(1);
  });

  it("exposes conditions as plain data", () => {
    const h = setup();
    h.conditions.start(LOGIN);
    const [current] = h.conditions.list() as AgentCondition[];
    expect(JSON.parse(JSON.stringify(current))).toEqual({
      ...LOGIN,
      startedAt: new Date(T0).toISOString(),
    });
  });
});
