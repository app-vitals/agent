import { describe, expect, test } from "bun:test";
import { createSessionActivity } from "./session-activity.ts";
import {
  DEFAULT_PACKAGE_CACHE_MAX_GB,
  parsePackageCacheMaxBytes,
  runToolCacheCap,
  selectCachesToClear,
} from "./tool-cache-cap.ts";

const GIB = 1024 ** 3;

describe("parsePackageCacheMaxBytes", () => {
  test("defaults to 10 GiB", () => {
    expect(DEFAULT_PACKAGE_CACHE_MAX_GB).toBe(10);
    expect(parsePackageCacheMaxBytes(undefined)).toBe(10 * GIB);
    expect(parsePackageCacheMaxBytes("")).toBe(10 * GIB);
    expect(parsePackageCacheMaxBytes("abc")).toBe(10 * GIB);
    expect(parsePackageCacheMaxBytes("-3")).toBe(10 * GIB);
  });
  test("reads a numeric GiB value", () => {
    expect(parsePackageCacheMaxBytes("2")).toBe(2 * GIB);
    expect(parsePackageCacheMaxBytes("0.5")).toBe(GIB / 2);
  });
});

describe("selectCachesToClear", () => {
  const c = (path: string, bytes: number) => ({ path, bytes });
  test("under budget selects nothing", () => {
    expect(selectCachesToClear([c("a", 5), c("b", 5)], 10)).toEqual([]);
  });
  test("clears largest first until within budget", () => {
    const sel = selectCachesToClear([c("a", 3), c("b", 8), c("c", 5)], 9);
    expect(sel.map((x) => x.path)).toEqual(["b"]);
    const sel2 = selectCachesToClear([c("a", 3), c("b", 8), c("c", 5)], 4);
    expect(sel2.map((x) => x.path)).toEqual(["b", "c"]);
  });
});

describe("runToolCacheCap gating", () => {
  test("does nothing while a session is running", async () => {
    const activity = createSessionActivity();
    const release = await activity.beginSession();
    let measured = false;
    const result = await runToolCacheCap({
      agentHome: "/nonexistent",
      maxBytes: 1,
      activity,
      listCaches: async () => {
        measured = true;
        return [];
      },
    });
    expect(result.skipped).toBe("busy");
    expect(measured).toBe(false);
    release();
  });

  test("a session starting after measurement stops the clearing", async () => {
    const activity = createSessionActivity();
    const cleared: string[] = [];
    const result = await runToolCacheCap({
      agentHome: "/nonexistent",
      maxBytes: 1,
      activity,
      listCaches: async () => {
        void activity.beginSession(); // starts mid-measurement
        return [{ path: "/x/a", bytes: 100 }];
      },
      clear: async (p) => {
        cleared.push(p);
      },
    });
    expect(cleared).toEqual([]);
    expect(result.cleared).toEqual([]);
  });

  test("one failing clear does not stop the pass", async () => {
    const activity = createSessionActivity();
    const cleared: string[] = [];
    const result = await runToolCacheCap({
      agentHome: "/nonexistent",
      maxBytes: 1,
      activity,
      log: () => {},
      listCaches: async () => [
        { path: "/x/a", bytes: 100 },
        { path: "/x/b", bytes: 50 },
      ],
      clear: async (p) => {
        if (p === "/x/a") throw new Error("boom");
        cleared.push(p);
      },
    });
    expect(cleared).toEqual(["/x/b"]);
    expect(result.failed).toEqual(["/x/a"]);
  });
});
