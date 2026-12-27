/**
 * runtime/shutdown.unit.test.ts
 *
 * Unit tests for the run gate and the ordered shutdown sequence. Time is a
 * fake clock advanced by the injected sleep, so the drain limit and settle
 * window are exact and nothing waits on the wall clock.
 */

import { describe, expect, it } from "bun:test";
import type { Clock } from "./clock.ts";
import {
  createRunGate,
  DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_SETTLE_MS,
  DEFAULT_SHUTDOWN_STEP_TIMEOUT_MS,
  runShutdownSequence,
  type ShutdownSequenceOptions,
} from "./shutdown.ts";

interface FakeTime {
  clock: Clock;
  sleep: (ms: number) => Promise<void>;
  elapsed(): number;
}

function fakeTime(): FakeTime {
  let t = 0;
  return {
    clock: { now: () => new Date(t) },
    sleep: async (ms) => {
      t += ms;
    },
    elapsed: () => t,
  };
}

function sequence(
  events: string[],
  overrides: Partial<ShutdownSequenceOptions> = {},
): ShutdownSequenceOptions {
  const time = fakeTime();
  return {
    stopIntake: [
      { name: "cron", run: () => void events.push("intake:cron") },
      { name: "slack", run: async () => void events.push("intake:slack") },
    ],
    activeCount: () => 0,
    stopServices: [
      { name: "proxy", run: async () => void events.push("service:proxy") },
      { name: "broker", run: async () => void events.push("service:broker") },
    ],
    clock: time.clock,
    sleep: time.sleep,
    log: () => {},
    ...overrides,
  };
}

const never = () => new Promise<never>(() => {});

describe("createRunGate", () => {
  it("passes arguments and result through while open", async () => {
    const gate = createRunGate({ log: () => {} });
    const run = gate.guard(async (a: string, b: number) => `${a}:${b}`);

    expect(gate.isClosed()).toBe(false);
    expect(await run("x", 2)).toBe("x:2");
  });

  it("passes a rejection through while open", async () => {
    const gate = createRunGate({ log: () => {} });
    const run = gate.guard(async () => {
      throw new Error("boom");
    });

    await expect(run()).rejects.toThrow("boom");
  });

  it("never starts or settles a run once closed, and logs no message content", async () => {
    const lines: string[] = [];
    const gate = createRunGate({ log: (line) => lines.push(line) });
    let started = 0;
    const run = gate.guard(async (_message: string) => {
      started++;
      return "done";
    });
    gate.close();

    let settled = false;
    void run("sample message text").then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Bun.sleep(20);

    expect(gate.isClosed()).toBe(true);
    expect(started).toBe(0);
    expect(settled).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("sample message text");
  });

  it("lets a run that is already past the gate finish", async () => {
    const gate = createRunGate({ log: () => {} });
    let finish: (value: string) => void = () => {};
    const run = gate.guard(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );

    const inFlight = run();
    gate.close();
    finish("done");

    expect(await inFlight).toBe("done");
  });
});

describe("runShutdownSequence — order", () => {
  it("stops intake, then drains, then stops services, one step after another", async () => {
    const events: string[] = [];
    let polls = 0;
    await runShutdownSequence(
      sequence(events, {
        activeCount: () => {
          if (polls++ === 0) events.push("drain");
          return 0;
        },
      }),
    );

    expect(events).toEqual([
      "intake:cron",
      "intake:slack",
      "drain",
      "service:proxy",
      "service:broker",
    ]);
  });

  it("does not start the next step until the previous one has finished", async () => {
    const events: string[] = [];
    await runShutdownSequence(
      sequence(events, {
        stopIntake: [
          {
            name: "slow",
            run: async () => {
              await Bun.sleep(10);
              events.push("slow done");
            },
          },
          { name: "next", run: () => void events.push("next") },
        ],
      }),
    );

    expect(events.slice(0, 2)).toEqual(["slow done", "next"]);
  });
});

describe("runShutdownSequence — drain", () => {
  it("does not stop services while a run is active", async () => {
    const events: string[] = [];
    const time = fakeTime();
    await runShutdownSequence(
      sequence(events, {
        clock: time.clock,
        sleep: time.sleep,
        activeCount: () => (time.elapsed() < 10_000 ? 1 : 0),
        stopServices: [
          {
            name: "proxy",
            run: () => void events.push(`service at ${time.elapsed()}`),
          },
        ],
      }),
    );

    // Idle from 10s, then the settle window.
    expect(events.at(-1)).toBe(`service at ${10_000 + 3_000}`);
  });

  it("stops waiting at the 30s limit and logs the active count", async () => {
    const events: string[] = [];
    const lines: string[] = [];
    const time = fakeTime();
    await runShutdownSequence(
      sequence(events, {
        clock: time.clock,
        sleep: time.sleep,
        activeCount: () => 2,
        log: (line) => lines.push(line),
      }),
    );

    expect(time.elapsed()).toBe(30_000);
    expect(events).toContain("service:broker");
    expect(lines.join("\n")).toContain("drain limit");
    expect(lines.join("\n")).toContain("2 active run(s)");
  });

  it("restarts the settle window when a run starts again, so a retry is not cut off", async () => {
    const time = fakeTime();
    let stoppedAt = -1;
    await runShutdownSequence(
      sequence([], {
        clock: time.clock,
        sleep: time.sleep,
        // Idle, then a retry from 2s to 5s, then idle.
        activeCount: () => {
          const t = time.elapsed();
          return t >= 2_000 && t < 5_000 ? 1 : 0;
        },
        stopServices: [
          {
            name: "proxy",
            run: () => {
              stoppedAt = time.elapsed();
            },
          },
        ],
      }),
    );

    expect(stoppedAt).toBe(8_000);
  });

  it("uses 30s drain, 3s settle and 15s step defaults", () => {
    expect(DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_SHUTDOWN_SETTLE_MS).toBe(3_000);
    expect(DEFAULT_SHUTDOWN_STEP_TIMEOUT_MS).toBe(15_000);
  });
});

describe("runShutdownSequence — failing and hanging steps", () => {
  it("logs a throwing or rejecting step and continues", async () => {
    const events: string[] = [];
    const lines: string[] = [];
    await runShutdownSequence(
      sequence(events, {
        stopIntake: [
          {
            name: "throws",
            run: () => {
              throw new Error("sync failure");
            },
          },
          {
            name: "rejects",
            run: async () => {
              throw new Error("async failure");
            },
          },
          { name: "after", run: () => void events.push("intake:after") },
        ],
        log: (line) => lines.push(line),
      }),
    );

    expect(events).toEqual(["intake:after", "service:proxy", "service:broker"]);
    const out = lines.join("\n");
    expect(out).toContain("throws");
    expect(out).toContain("sync failure");
    expect(out).toContain("rejects");
    expect(out).toContain("async failure");
  });

  it("gives up on a hanging step after the step timeout and continues", async () => {
    const events: string[] = [];
    const lines: string[] = [];
    await runShutdownSequence(
      sequence(events, {
        stopIntake: [{ name: "hangs-intake", run: never }],
        stopServices: [
          { name: "hangs-service", run: never },
          { name: "broker", run: () => void events.push("service:broker") },
        ],
        stepTimeoutMs: 20,
        log: (line) => lines.push(line),
      }),
    );

    expect(events).toEqual(["service:broker"]);
    const out = lines.join("\n");
    expect(out).toContain("hangs-intake");
    expect(out).toContain("hangs-service");
    expect(out).toContain("timed out");
  });

  it("still stops services when the active count cannot be read", async () => {
    const events: string[] = [];
    await runShutdownSequence(
      sequence(events, {
        activeCount: () => {
          throw new Error("no count");
        },
      }),
    );

    expect(events).toContain("service:broker");
  });
});
