/**
 * lib/plugin-gen/transform-check.unit.test.ts
 *
 * Unit tests for the frontmatter hook and the forbidden-string check with a
 * ratchet baseline, using a throwaway target that uses all of them.
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  applyFrontmatter,
  FrontmatterError,
  PluginGenError,
  type PluginTarget,
  registerTarget,
} from "./engine.ts";
import { check, generate } from "./generate.ts";

const BASELINE = "plugin-src/forbidden-baseline.json";

const target: PluginTarget = {
  name: "tx-target",
  tokens: {
    pluginRoot: "$R",
    configDir: ".c",
    command: (p, n) => `/${p}:${n}`,
  },
  mapPath: (p) => p,
  fragmentDir: "fragments/tx-target",
  frontmatter: (entry) => {
    if (entry.key === "model") return null;
    if (entry.key === "name") {
      if (!/^[a-z-]+$/.test(entry.value)) {
        throw new FrontmatterError(`name "${entry.value}" must be lowercase`);
      }
      return { ...entry, value: `x-${entry.value}` };
    }
    return entry;
  },
  forbidden: { strings: ["BADWORD"], baseline: BASELINE },
};

const plain: PluginTarget = {
  ...target,
  name: "tx-plain",
  fragmentDir: "fragments/tx-plain",
  frontmatter: undefined,
  forbidden: undefined,
};

beforeAll(() => {
  registerTarget(target);
  registerTarget(plain);
});

describe("applyFrontmatter", () => {
  const doc = "---\nname: demo\nmodel: opus\ntools:\n  - a\n  - b\n---\nbody\n";

  test("drops, rewrites and keeps entries, preserving continuation lines", () => {
    expect(applyFrontmatter(doc, target, "f.md")).toBe(
      "---\nname: x-demo\ntools:\n  - a\n  - b\n---\nbody\n",
    );
  });

  test("is a no-op without a hook, without frontmatter, or unterminated", () => {
    expect(applyFrontmatter(doc, plain, "f.md")).toBe(doc);
    expect(applyFrontmatter("no fm\n", target, "f.md")).toBe("no fm\n");
    expect(applyFrontmatter("---\nmodel: x\n", target, "f.md")).toBe(
      "---\nmodel: x\n",
    );
  });

  test("validation errors name file and line", () => {
    try {
      applyFrontmatter("---\nmodel: x\nname: Bad\n---\n", target, "src/a.md");
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(PluginGenError);
      expect((err as Error).message).toBe(
        'src/a.md:3: name "Bad" must be lowercase',
      );
    }
  });
});

describe("forbidden-string check", () => {
  let root: string;
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const baseline = (violations: unknown[]) =>
    write(BASELINE, JSON.stringify({ violations }));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "plugin-gen-tx-"));
    write(
      "plugin-src/plugin-gen.json",
      JSON.stringify({
        mappings: [{ src: "plugin-src/demo", out: "out", target: "tx-target" }],
      }),
    );
    write(
      "plugin-src/demo/a.md",
      "---\nname: demo\nmodel: opus\n---\nok\nhas BADWORD here\n",
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("generate refuses a violation not in the baseline and writes nothing", () => {
    expect(() => generate({ root })).toThrow(
      /out\/a\.md:5: forbidden string "BADWORD"/,
    );
    expect(() => readFileSync(join(root, "out/a.md"))).toThrow();
  });

  test("check prints file and line for a new violation", () => {
    const result = check({ root });
    expect(result.ok).toBe(false);
    const forbidden = result.problems.filter((p) => p.kind === "forbidden");
    expect(forbidden.map((p) => p.message)).toEqual([
      'out/a.md:5: forbidden string "BADWORD" (1 found, baseline allows 0)',
    ]);
  });

  test("a baselined violation passes; generation applies the frontmatter hook", () => {
    baseline([{ path: "out/a.md", string: "BADWORD", count: 1 }]);
    generate({ root });
    expect(readFileSync(join(root, "out/a.md"), "utf8")).toBe(
      "---\nname: x-demo\n---\nok\nhas BADWORD here\n",
    );
    expect(check({ root })).toEqual({ ok: true, problems: [] });
  });

  test("an extra occurrence beyond the baseline fails", () => {
    baseline([{ path: "out/a.md", string: "BADWORD", count: 1 }]);
    write("plugin-src/demo/a.md", "has BADWORD\nand BADWORD\n");
    const result = check({ root });
    expect(result.problems.map((p) => p.message)).toContain(
      'out/a.md:2: forbidden string "BADWORD" (2 found, baseline allows 1)',
    );
  });

  test("a baseline listing more than remains fails (only shrinks)", () => {
    baseline([{ path: "out/a.md", string: "BADWORD", count: 2 }]);
    const result = check({ root });
    expect(result.ok).toBe(false);
    expect(
      result.problems
        .filter((p) => p.kind !== "missing")
        .map((p) => [p.kind, p.message]),
    ).toEqual([
      [
        "baseline-stale",
        `${BASELINE}: baseline lists 2 of "BADWORD" in out/a.md but 1 remain; lower or remove the entry (the baseline can only shrink)`,
      ],
    ]);
  });

  test("a baseline entry for a file with no occurrence fails", () => {
    baseline([{ path: "out/gone.md", string: "BADWORD", count: 1 }]);
    write("plugin-src/demo/a.md", "clean\n");
    expect(
      check({ root }).problems.filter((p) => p.kind === "baseline-stale"),
    ).toHaveLength(1);
  });

  test("a target without forbidden config is never checked", () => {
    write(
      "plugin-src/plugin-gen.json",
      JSON.stringify({
        mappings: [{ src: "plugin-src/demo", out: "out", target: "tx-plain" }],
      }),
    );
    generate({ root });
    expect(check({ root }).ok).toBe(true);
  });
});
