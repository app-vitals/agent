import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { Diagnostics } from "./check-breaking-change-diag.ts";
import {
  type LocalDeps,
  parseArgs,
  runLocal,
  withSpecFiles,
} from "./check-breaking-change-local.ts";

describe("parseArgs", () => {
  test("PR number", () => {
    expect(parseArgs(["123"])).toEqual({ kind: "pr", pr: 123 });
  });
  test("base..head", () => {
    expect(parseArgs(["origin/main..abc123"])).toEqual({
      kind: "range",
      base: "origin/main",
      head: "abc123",
    });
  });
  test("rejects none, extra and malformed args", () => {
    for (const a of [[], ["1", "2"], ["main"], ["a...b"], ["..b"], ["a.."]]) {
      expect("error" in parseArgs(a)).toBe(true);
    }
  });
});

function deps(over: Partial<LocalDeps> = {}) {
  const lines: string[] = [];
  const generated: string[] = [];
  const d: LocalDeps = {
    log: (l) => lines.push(l),
    diag: new Diagnostics(),
    env: {},
    resolvePr: () => ({ base: "b", head: "h" }),
    mergeBase: () => "mb",
    checkoutAt: () => true,
    generate: (p) => {
      generated.push(p);
      return true;
    },
    hasOasdiff: () => false,
    classifyOpenApi: () => "clean",
    classifyExports: () => "clean",
    makeScratchRoot: () => "/tmp/scratch-x",
    readReport: () => '{"hasBreakingChanges":false}',
    ...over,
  };
  return { d, lines, generated };
}

describe("runLocal", () => {
  test("generates admin then chat clients first and keeps the scratch dir", () => {
    const { d, lines, generated } = deps();
    expect(runLocal(["a..b"], d)).toBe(0);
    expect(generated).toEqual(["admin", "chat"]);
    const out = lines.join("\n");
    expect(out).toContain("db:generate");
    expect(out).toContain("exports verdict: clean");
    expect(out).toContain("scratch dir kept: /tmp/scratch-x");
  });
  test("missing oasdiff is a clear skip, not a pass or failure", () => {
    const { d, lines } = deps({
      classifyOpenApi: () => {
        throw new Error("must not run");
      },
    });
    expect(runLocal(["a..b"], d)).toBe(0);
    expect(lines.join("\n")).toContain("OpenAPI surface SKIPPED: oasdiff");
  });
  test("breaking exports verdict exits 1", () => {
    const { d } = deps({ classifyExports: () => "breaking" });
    expect(runLocal(["a..b"], d)).toBe(1);
  });
  test("db:generate failure is reported as failed", () => {
    const { d, lines } = deps({ generate: () => false });
    expect(runLocal(["a..b"], d)).toBe(1);
    expect(lines.join("\n")).toContain("exports verdict: failed");
  });
  test("warns but continues when the checkout is not at the head", () => {
    let askedFor = "";
    const { d, lines } = deps({
      checkoutAt: (h) => {
        askedFor = h;
        return false;
      },
    });
    expect(runLocal(["a..b"], d)).toBe(0);
    expect(askedFor).toBe("b");
    const out = lines.join("\n");
    expect(out).toContain(
      "WARNING: this checkout's HEAD is not the head revision (b)",
    );
    expect(out).toContain("exports verdict: clean");
  });
  test("no checkout warning when HEAD is the head", () => {
    const { d, lines } = deps();
    runLocal(["a..b"], d);
    expect(lines.join("\n")).not.toContain("WARNING");
  });
  test("usage error exits 2", () => {
    const { d } = deps();
    expect(runLocal([], d)).toBe(2);
  });
  test("PR numbers resolve through resolvePr", () => {
    let asked = 0;
    const { d } = deps({
      resolvePr: (n) => {
        asked = n;
        return { base: "b", head: "h" };
      },
    });
    runLocal(["42"], d);
    expect(asked).toBe(42);
  });
});

describe("withSpecFiles", () => {
  test("specs are on disk when run starts and the dir is removed after", () => {
    let dir = "";
    const out = withSpecFiles("BASE", "HEAD", (b, h) => {
      dir = dirname(b);
      expect(readFileSync(b, "utf8")).toBe("BASE");
      expect(readFileSync(h, "utf8")).toBe("HEAD");
      return 7;
    });
    expect(out).toBe(7);
    expect(existsSync(dir)).toBe(false);
  });
  test("removes the dir when run throws", () => {
    let dir = "";
    expect(() =>
      withSpecFiles("a", "b", (b) => {
        dir = dirname(b);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(existsSync(dir)).toBe(false);
  });
});
