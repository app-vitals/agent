import { describe, expect, it, spyOn } from "bun:test";
import { createRunSupervisor } from "./agent-run/supervisor.ts";
import type { RuntimeAdapter, RuntimeEvent } from "./agent-run/types.ts";
import { createRunClaude } from "./claude.ts";
import {
  type AgentExtension,
  type AgentExtensionContext,
  classifyAllGeneric,
  composeExtensions,
  type ExtensionCronJob,
  type PeriodicPass,
  planCronSchedule,
  runPeriodicPasses,
} from "./agent-extension.ts";

const job = (id: string, enabled = true): ExtensionCronJob => ({
  id,
  name: id,
  enabled,
  parentCronId: null,
});

describe("planCronSchedule", () => {
  it("calls onCronJobs before classifyCronJobs, with the same fresh list", () => {
    const calls: string[] = [];
    const jobs = [job("a")];
    const extension: AgentExtension = {
      onCronJobs: (j) => {
        calls.push(`onCronJobs:${j === jobs}`);
      },
      classifyCronJobs: (j) => {
        calls.push(`classify:${j === jobs}`);
        return [];
      },
    };
    planCronSchedule(extension, jobs);
    planCronSchedule(extension, jobs);
    expect(calls).toEqual([
      "onCronJobs:true",
      "classify:true",
      "onCronJobs:true",
      "classify:true",
    ]);
  });

  it("defaults to all-generic when the extension has no classifier", () => {
    const planned = planCronSchedule({}, [job("a"), job("b", false)]);
    expect(planned).toEqual([{ job: job("a"), dispatch: "generic" }]);
  });
});

describe("AgentExtensionContext", () => {
  it("has an optional conditions field, so a context without it is still valid", () => {
    const { conditions }: Pick<AgentExtensionContext, "conditions"> = {};
    expect(conditions).toBeUndefined();
  });
});

describe("classifyAllGeneric", () => {
  it("keeps only enabled jobs, all generic", () => {
    expect(
      classifyAllGeneric([job("a"), job("b", false)]).map((e) => e.dispatch),
    ).toEqual(["generic"]);
  });
});

describe("runPeriodicPasses", () => {
  it("runs passes in order and isolates a failing pass with its own log prefix", async () => {
    const order: string[] = [];
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const pass = (name: string, fail = false): PeriodicPass => ({
      name,
      logPrefix: `[${name}]`,
      run: async () => {
        order.push(name);
        if (fail) throw new Error("boom");
      },
    });
    await runPeriodicPasses([pass("one"), pass("two", true), pass("three")]);
    expect(order).toEqual(["one", "two", "three"]);
    expect(errors).toHaveBeenCalledWith(
      "[two]",
      "tick failed (non-fatal):",
      "boom",
    );
    errors.mockRestore();
  });
});

describe("composeExtensions", () => {
  it("with no extensions behaves like an agent with no specialty behavior", async () => {
    const extension = composeExtensions([]);
    expect(() => extension.onConfigSync?.({})).not.toThrow();
    expect(extension.periodicPasses).toEqual([]);
    expect(planCronSchedule(extension, [job("a"), job("b", false)])).toEqual([
      { job: job("a"), dispatch: "generic" },
    ]);
    expect(extension.dispatchLoop).toBeUndefined();
  });

  it("returns a single extension as-is", () => {
    const stub: AgentExtension = { periodicPasses: [] };
    expect(composeExtensions([stub])).toBe(stub);
  });

  it("fans out notify hooks and concatenates passes in order", () => {
    const calls: string[] = [];
    const pass = (name: string): PeriodicPass => ({
      name,
      logPrefix: `[${name}]`,
      run: async () => {},
    });
    const a: AgentExtension = {
      onConfigSync: () => calls.push("a:sync"),
      onCronJobs: () => calls.push("a:jobs"),
      periodicPasses: [pass("a1")],
    };
    const b: AgentExtension = {
      onConfigSync: () => calls.push("b:sync"),
      periodicPasses: [pass("b1"), pass("b2")],
    };
    const composed = composeExtensions([a, b]);
    composed.onConfigSync?.({});
    composed.onCronJobs?.([]);
    expect(calls).toEqual(["a:sync", "b:sync", "a:jobs"]);
    expect(composed.periodicPasses?.map((p) => p.name)).toEqual([
      "a1",
      "b1",
      "b2",
    ]);
  });

  it("concatenates recovery sources in order", () => {
    const source = (name: string) => ({
      name,
      interrupted: async () => [],
      resume: async () => "finished" as const,
    });
    const composed = composeExtensions([
      { recoverySources: [source("a")] },
      {},
      { recoverySources: [source("b")] },
    ]);
    expect(composed.recoverySources?.map((s) => s.name)).toEqual(["a", "b"]);
  });

  it("lets the first extension defining classify / dispatchLoop own it", async () => {
    const dispatched: string[] = [];
    const owner: AgentExtension = {
      classifyCronJobs: (jobs) =>
        jobs.map((j) => ({ job: j, dispatch: "loop" })),
      dispatchLoop: async (id) => {
        dispatched.push(id);
      },
    };
    const composed = composeExtensions([
      {},
      owner,
      { dispatchLoop: async () => {} },
    ]);
    expect(planCronSchedule(composed, [job("x")])[0].dispatch).toBe("loop");
    await composed.dispatchLoop?.("x");
    expect(dispatched).toEqual(["x"]);
  });
});

describe("AgentExtensionContext.runner", () => {
  const enc = new TextEncoder();
  const fakeSpawner = ((cmd: string[]) => {
    const line =
      cmd[0] === "claude"
        ? JSON.stringify({
            type: "result",
            result: "from-claude",
            session_id: "s",
            is_error: false,
          })
        : JSON.stringify({ t: "result", text: "from-stub" });
    const empty = () =>
      new ReadableStream<Uint8Array>({ start: (c) => c.close() });
    return {
      stdout: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(`${line}\n`));
          c.close();
        },
      }),
      stderr: empty(),
      exited: Promise.resolve(0),
      kill: () => {},
    };
  }) as unknown as typeof Bun.spawn;

  const stubAdapter: RuntimeAdapter = {
    kind: "codex",
    binary: "stub-cli",
    buildArgs: (i) => [i.message],
    isResumeArgs: () => false,
    interpretLine: (line): RuntimeEvent | undefined => {
      const p = JSON.parse(line) as { t?: string; text?: string };
      return p.t === "result"
        ? { kind: "result", result: p.text ?? "", isError: false }
        : undefined;
    },
    isTransientError: () => false,
    classifyFailure: () => undefined,
    normalizeResult: () => ({}),
  };

  it("accepts the runner returned by createRunClaude and by another adapter's supervisor", async () => {
    const claudeRunner: AgentExtensionContext["runner"] =
      createRunClaude(fakeSpawner);
    const stubRunner: AgentExtensionContext["runner"] = createRunSupervisor({
      adapter: stubAdapter,
      spawner: fakeSpawner,
      sessions: { get: () => undefined, set: () => {} },
      workspace: process.cwd(),
      timeoutMs: 5000,
      idleTimeoutMs: 5000,
      resolveArgsConfig: () => ({ model: "m", allowedTools: [] }),
    });
    expect((await claudeRunner("hi")).result).toBe("from-claude");
    expect((await stubRunner("hi")).result).toBe("from-stub");
  });
});
