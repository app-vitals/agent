import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  createStartupRecovery,
  markInterruptedCronRuns,
  type RecoveryItem,
  type RecoverySource,
  recoverFromSource,
} from "./startup-recovery.ts";

const STARTED_AT = new Date("2026-01-01T08:00:00.000Z");

let lines: string[];
let spies: Array<{ mockRestore(): void }>;

beforeEach(() => {
  lines = [];
  const record = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  spies = [
    spyOn(console, "log").mockImplementation(record),
    spyOn(console, "error").mockImplementation(record),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

const startLines = () => lines.filter((l) => l.includes("event=start"));
const resultLines = () => lines.filter((l) => l.includes(" result="));
const never = <T>() => new Promise<T>(() => {});

function source(
  name: string,
  items: RecoveryItem[],
  resume: RecoverySource["resume"] = async () => "finished",
): RecoverySource {
  return { name, interrupted: async () => items, resume };
}

describe("recoverFromSource", () => {
  test("logs found, started and completed for each item", async () => {
    await recoverFromSource(source("fake", [{ id: "a", attempt: 1 }]));

    expect(lines).toEqual([
      "[recovery] source=fake item=a attempt=1 result=interrupted",
      "[recovery] source=fake item=a attempt=1 result=resumed",
      "[recovery] source=fake item=a attempt=1 result=finished",
    ]);
  });

  test("logs interrupted_again when a resume does not complete", async () => {
    await recoverFromSource(
      source("fake", [{ id: "a", attempt: 2 }], async () => {
        return "interrupted_again";
      }),
    );

    expect(lines.at(-1)).toBe(
      "[recovery] source=fake item=a attempt=2 result=interrupted_again",
    );
  });

  test("a throwing resume does not stop the other items or quote the error", async () => {
    await recoverFromSource(
      source(
        "fake",
        [
          { id: "a", attempt: 1 },
          { id: "b", attempt: 1 },
        ],
        async (item) => {
          if (item.id === "a") throw new Error("private words");
          return "finished";
        },
      ),
    );

    expect(lines).toContain(
      "[recovery] source=fake item=a attempt=1 result=interrupted_again",
    );
    expect(lines).toContain(
      "[recovery] source=fake item=b attempt=1 result=finished",
    );
    expect(lines.join("\n")).not.toContain("private words");
  });

  test("a given-up item is logged once and never resumed", async () => {
    const resumed: string[] = [];
    await recoverFromSource(
      source("fake", [{ id: "a", attempt: 1, gaveUp: true }], async (item) => {
        resumed.push(item.id);
        return "finished";
      }),
    );

    expect(resumed).toEqual([]);
    expect(lines).toEqual([
      "[recovery] source=fake item=a attempt=1 result=gave_up",
    ]);
  });

  test("never rejects when listing items throws", async () => {
    await recoverFromSource({
      name: "fake",
      interrupted: () => {
        throw new TypeError("private words");
      },
      resume: async () => "finished",
    });

    expect(lines).toEqual([
      "[recovery] event=error source=fake error=TypeError",
    ]);
  });
});

describe("createStartupRecovery", () => {
  test("writes the start line with zero items", async () => {
    const recovery = createStartupRecovery({
      startedAt: STARTED_AT,
      counts: [{ field: "other_items", count: async () => 0 }],
    });

    await recovery.start();

    expect(lines).toEqual([
      "[recovery] event=start interrupted_runs=0 other_items=0",
    ]);
  });

  test("marks runs started before the process start and logs each", async () => {
    const asked: Date[] = [];
    const recovery = createStartupRecovery({
      startedAt: STARTED_AT,
      markInterruptedRuns: async (startedBefore) => {
        asked.push(startedBefore);
        return ["run-1", "run-2"];
      },
    });

    await recovery.start();

    expect(asked).toEqual([STARTED_AT]);
    expect(lines).toEqual([
      "[recovery] event=start interrupted_runs=2",
      "[recovery] source=cron item=run-1 attempt=1 result=interrupted",
      "[recovery] source=cron item=run-2 attempt=1 result=interrupted",
    ]);
  });

  test("starts only once", async () => {
    let calls = 0;
    const recovery = createStartupRecovery({
      startedAt: STARTED_AT,
      markInterruptedRuns: async () => {
        calls++;
        return [];
      },
    });

    await Promise.all([recovery.start(), recovery.start()]);
    await recovery.start();

    expect(calls).toBe(1);
    expect(startLines()).toHaveLength(1);
  });

  test("still writes the start line when the admin call fails", async () => {
    const recovery = createStartupRecovery({
      startedAt: STARTED_AT,
      markInterruptedRuns: async () => {
        throw new Error("HTTP 503");
      },
    });

    await recovery.start();

    expect(startLines()).toEqual(["[recovery] event=start interrupted_runs=0"]);
    expect(lines).toContain(
      "[recovery] event=error source=cron error=HTTP 503",
    );
    expect(resultLines()).toEqual([]);
  });

  test("gives up on a slow admin call and a slow count, and aborts the call", async () => {
    let signal: AbortSignal | undefined;
    const recovery = createStartupRecovery({
      startedAt: STARTED_AT,
      timeoutMs: 10,
      markInterruptedRuns: (_before, s) => {
        signal = s;
        return never();
      },
      counts: [{ field: "other_items", count: () => never() }],
    });

    await recovery.start();

    expect(startLines()).toEqual([
      "[recovery] event=start interrupted_runs=0 other_items=0",
    ]);
    expect(signal?.aborted).toBe(true);
  });

  test("a slow or throwing source does not hold up the others", async () => {
    const recovery = createStartupRecovery({ startedAt: STARTED_AT });
    const slow: RecoverySource = {
      name: "slow",
      interrupted: () => never(),
      resume: async () => "finished",
    };
    const broken: RecoverySource = {
      name: "broken",
      interrupted: async () => {
        throw new Error("boom");
      },
      resume: async () => "finished",
    };

    void recovery.recover([
      slow,
      broken,
      source("good", [{ id: "a", attempt: 1 }]),
    ]);
    await Bun.sleep(5);

    expect(lines).toContain(
      "[recovery] source=good item=a attempt=1 result=finished",
    );
  });
});

describe("markInterruptedCronRuns", () => {
  const options = {
    apiUrl: "http://admin.test",
    agentId: "agent-1",
    apiKey: "test-key",
    startedBefore: STARTED_AT,
    signal: new AbortController().signal,
  };

  test("posts startedBefore with the agent key and returns the run ids", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const ids = await markInterruptedCronRuns({
      ...options,
      fetch: async (url, init) => {
        requests.push({ url: String(url), init });
        return Response.json({ runs: [{ id: "run-1" }] });
      },
    });

    expect(ids).toEqual(["run-1"]);
    expect(requests[0]?.url).toBe(
      "http://admin.test/agents/agent-1/cron-runs/interrupted",
    );
    expect(requests[0]?.init?.method).toBe("POST");
    expect(requests[0]?.init?.headers).toMatchObject({
      Authorization: "Bearer test-key",
    });
    expect(requests[0]?.init?.body).toBe(
      JSON.stringify({ startedBefore: STARTED_AT.toISOString() }),
    );
    expect(requests[0]?.init?.signal).toBe(options.signal);
  });

  test("throws on an error status", async () => {
    await expect(
      markInterruptedCronRuns({
        ...options,
        fetch: async () => new Response("nope", { status: 503 }),
      }),
    ).rejects.toThrow("HTTP 503");
  });
});
