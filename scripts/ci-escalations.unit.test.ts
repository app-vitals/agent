import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  type ConsumersClient,
  evaluate,
  type TaskStoreClient,
} from "./check-breaking-change.ts";

type Entry = { check: string; logPattern: string; reason: string };

const entries: Entry[] = JSON.parse(
  readFileSync(
    new URL("../.shipwright/ci-escalations.json", import.meta.url),
    "utf8",
  ),
);

const REPO = "acme/upstream";
const consumers: ConsumersClient = { downstreamRepos: async () => ["acme/c"] };

async function messagesFor(store: Partial<TaskStoreClient>) {
  const taskStore: TaskStoreClient = {
    tasksForPr: async () => [],
    tasksForRepo: async () => [],
    ...store,
  };
  return (await evaluate({ repo: REPO, prNumber: 1, taskStore, consumers }))
    .messages;
}

describe(".shipwright/ci-escalations.json", () => {
  test("is a list with one gates entry in the {check, logPattern, reason} shape", () => {
    expect(entries).toHaveLength(1);
    const [e] = entries;
    expect(Object.keys(e).sort()).toEqual(["check", "logPattern", "reason"]);
    expect(e.check).toBe("gates (lint / typecheck / boundary)");
    expect(e.reason.length).toBeGreaterThan(0);
    expect(() => new RegExp(e.logPattern)).not.toThrow();
  });

  test("pattern matches the real missing-downstream message only", async () => {
    const re = new RegExp(entries[0].logPattern);
    const missing = await messagesFor({
      tasksForPr: async () => [{ id: "T-1" }],
    });
    expect(missing.join()).toContain("downstream task(s) missing");
    expect(missing.some((m) => re.test(m))).toBe(true);

    const noTask = await messagesFor({});
    const covered = await messagesFor({
      tasksForPr: async () => [{ id: "T-1" }],
      tasksForRepo: async () => [{ id: "D", dependencies: ["T-1@released"] }],
    });
    const lookup = await messagesFor({
      tasksForPr: async () => {
        throw new Error("boom");
      },
    });
    for (const m of [...noTask, ...covered, ...lookup]) {
      expect(re.test(m)).toBe(false);
    }
  });
});
