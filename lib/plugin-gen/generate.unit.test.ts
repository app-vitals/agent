/**
 * lib/plugin-gen/generate.unit.test.ts
 *
 * Unit tests for generate and check over a manifest in a scratch directory.
 * Uses two throwaway targets with different tokens and different output
 * layouts, to show the engine is not shaped around any one target.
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
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { registerTarget } from "./engine.ts";
import { check, generate } from "./generate.ts";

const MANIFEST = "plugin-src/plugin-gen.json";

beforeAll(() => {
  registerTarget({
    name: "gen-flat",
    tokens: {
      pluginRoot: "$FLAT_ROOT",
      configDir: ".flat/demo",
      command: (plugin, name) => `/${plugin}:${name}`,
    },
    mapPath: (p) => p,
    fragmentDir: "fragments/gen-flat",
  });
  // A second layout: commands/<x>.md -> prompts/<plugin-less x>.md, and every
  // other file nested under docs/.
  registerTarget({
    name: "gen-nested",
    tokens: {
      pluginRoot: "~/.nested/plugins/demo",
      configDir: "~/.nested/state",
      command: (plugin, name) => `$${plugin}-${name}`,
    },
    mapPath: (p) =>
      p.startsWith("commands/")
        ? `prompts/${p.slice("commands/".length)}`
        : `docs/${p}`,
    fragmentDir: "fragments/gen-nested",
  });
  // A faulty mapper: README.md maps to whatever `escapeTo` holds.
  registerTarget({
    name: "gen-escape",
    tokens: {
      pluginRoot: "$ESCAPE_ROOT",
      configDir: ".escape",
      command: (plugin, name) => `/${plugin}:${name}`,
    },
    mapPath: (p) => (p === "README.md" ? escapeTo : p),
    fragmentDir: "fragments/gen-escape",
  });
  // Depth-aware root, a lint hook and nesting under skills/<x>/.
  registerTarget({
    name: "gen-lint",
    tokens: {
      pluginRoot: "root",
      pluginRootFor: (outPath) => `root(${outPath})`,
      configDir: ".lint",
      command: (plugin, name) => `/${plugin}:${name}`,
    },
    mapPath: (p) => p,
    fragmentDir: "fragments/gen-lint",
    lint: ({ content, outPath, file }) => [
      ...(content.includes("ERR")
        ? [{ level: "error" as const, message: `bad ${outPath}`, line: 2 }]
        : []),
      ...(content.includes("WARN")
        ? [{ level: "warn" as const, message: `careful ${file}` }]
        : []),
    ],
  });
  // A mapper that sends every source file to the same output path.
  registerTarget({
    name: "gen-collide",
    tokens: {
      pluginRoot: "$COLLIDE_ROOT",
      configDir: ".collide",
      command: (plugin, name) => `/${plugin}:${name}`,
    },
    mapPath: () => "same.md",
    fragmentDir: "fragments/gen-collide",
  });
});

let escapeTo = "README.md";

function writeManifest(rel: string, target: string): void {
  write(
    rel,
    JSON.stringify({
      mappings: [{ src: "plugin-src/demo", out: "out/x", target }],
    }),
  );
}

let root: string;

function write(rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function read(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "plugin-gen-generate-"));
  write(
    MANIFEST,
    JSON.stringify({
      mappings: [
        { src: "plugin-src/demo", out: "out/flat", target: "gen-flat" },
        { src: "plugin-src/demo", out: "out/nested", target: "gen-nested" },
      ],
    }),
  );
  write(
    "plugin-src/demo/commands/run.md",
    "Run {% cmd demo:run %} from {% plugin_root %}.\n{% include footer %}\n",
  );
  write("plugin-src/demo/README.md", "State lives in {% config_dir %}.\n");
  write("plugin-src/demo/notes.txt", "not markdown {% ignored %}\n");
  write("plugin-src/fragments/gen-flat/footer.md", "flat footer");
  write("plugin-src/fragments/gen-nested/footer.md", "nested footer");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("generate", () => {
  test("renders .md.template sources but only checks .md orphans", () => {
    write("plugin-src/demo/tpl/A.md.template", "Root {% plugin_root %}\n");
    write("out/flat/tpl/Other.md.template", "unrelated seeded file\n");
    const result = generate({ root });
    expect(read("out/flat/tpl/A.md.template")).toBe("Root $FLAT_ROOT\n");
    expect(result.removed).toEqual([]);
    expect(existsSync(join(root, "out/flat/tpl/Other.md.template"))).toBe(true);
    expect(check({ root }).ok).toBe(true);
  });

  test("renders each mapping with its own tokens and path layout", () => {
    const result = generate({ root });
    expect(read("out/flat/commands/run.md")).toBe(
      "Run /demo:run from $FLAT_ROOT.\nflat footer\n",
    );
    expect(read("out/flat/README.md")).toBe("State lives in .flat/demo.\n");
    expect(read("out/nested/prompts/run.md")).toBe(
      "Run $demo-run from ~/.nested/plugins/demo.\nnested footer\n",
    );
    expect(read("out/nested/docs/README.md")).toBe(
      "State lives in ~/.nested/state.\n",
    );
    expect(existsSync(join(root, "out/nested/commands"))).toBe(false);
    expect(result.written.sort()).toEqual([
      "out/flat/README.md",
      "out/flat/commands/run.md",
      "out/nested/docs/README.md",
      "out/nested/prompts/run.md",
    ]);
  });

  test("only markdown is rendered", () => {
    generate({ root });
    expect(existsSync(join(root, "out/flat/notes.txt"))).toBe(false);
  });

  test("removes orphan markdown from mapped output directories", () => {
    write("out/flat/stale.md", "old");
    write("out/flat/keep.json", "{}");
    const result = generate({ root });
    expect(existsSync(join(root, "out/flat/stale.md"))).toBe(false);
    expect(existsSync(join(root, "out/flat/keep.json"))).toBe(true);
    expect(result.removed).toEqual(["out/flat/stale.md"]);
  });

  test("a render error propagates with the source file and line", () => {
    write("plugin-src/demo/bad.md", "ok\n{% bogus %}\n");
    expect(() => generate({ root })).toThrow("plugin-src/demo/bad.md:2");
  });

  test("a missing fragment names the fragment path", () => {
    write("plugin-src/demo/inc.md", "{% include gone %}");
    expect(() => generate({ root })).toThrow(
      "plugin-src/fragments/gen-flat/gone.md",
    );
  });

  test("a missing manifest is a clear error", () => {
    rmSync(join(root, MANIFEST));
    expect(() => generate({ root })).toThrow(`${MANIFEST}: manifest not found`);
  });

  test("a missing source directory is a clear error", () => {
    rmSync(join(root, "plugin-src/demo"), { recursive: true });
    expect(() => generate({ root })).toThrow(
      "mappings[0].src: source directory plugin-src/demo not found",
    );
  });

  test("a custom manifest path is honoured", () => {
    write(
      "alt/gen.json",
      JSON.stringify({
        mappings: [
          { src: "plugin-src/demo", out: "alt-out", target: "gen-flat" },
        ],
      }),
    );
    write("alt/fragments/gen-flat/footer.md", "alt footer");
    generate({ root, manifest: "alt/gen.json" });
    expect(read("alt-out/commands/run.md")).toContain("alt footer");
  });

  for (const escaped of [
    "../escape.md",
    "a/../../escape.md",
    "/abs.md",
    "..",
  ]) {
    test(`a mapPath result "${escaped}" that leaves out is rejected before any write`, () => {
      escapeTo = escaped;
      try {
        writeManifest(MANIFEST, "gen-escape");
        write("plugin-src/fragments/gen-escape/footer.md", "escape footer");
        expect(() => generate({ root })).toThrow(
          `target "gen-escape": mapPath("README.md") returned "${escaped}", which leaves out/x`,
        );
        expect(() => check({ root })).toThrow("which leaves out/x");
        expect(existsSync(join(root, "out"))).toBe(false);
      } finally {
        escapeTo = "README.md";
      }
    });
  }

  test("a mapPath result that stays inside out is accepted", () => {
    escapeTo = "sub/../inside.md";
    try {
      writeManifest(MANIFEST, "gen-escape");
      write("plugin-src/fragments/gen-escape/footer.md", "escape footer");
      generate({ root });
      expect(read("out/x/inside.md")).toBe("State lives in .escape.\n");
    } finally {
      escapeTo = "README.md";
    }
  });

  test("two sources mapping to one output path is rejected before any write", () => {
    writeManifest(MANIFEST, "gen-collide");
    write("plugin-src/fragments/gen-collide/footer.md", "collide footer");
    expect(() => generate({ root })).toThrow(
      "out/x/same.md would be generated from both plugin-src/demo/README.md and plugin-src/demo/commands/run.md",
    );
    expect(() => check({ root })).toThrow("would be generated from both");
    expect(existsSync(join(root, "out"))).toBe(false);
  });

  test("two mappings with different targets writing one output path is rejected", () => {
    write(
      MANIFEST,
      JSON.stringify({
        mappings: [
          { src: "plugin-src/demo", out: "out/shared", target: "gen-flat" },
          { src: "plugin-src/demo", out: "out/shared", target: "gen-escape" },
        ],
      }),
    );
    write("plugin-src/fragments/gen-escape/footer.md", "escape footer");
    expect(() => generate({ root })).toThrow(
      "out/shared/README.md would be generated from both plugin-src/demo/README.md and plugin-src/demo/README.md",
    );
  });
});

describe("check", () => {
  test("passes right after generate", () => {
    generate({ root });
    expect(check({ root })).toEqual({ ok: true, problems: [], warnings: [] });
  });

  test("fails when a generated file differs, naming the source and command", () => {
    generate({ root });
    write("out/nested/prompts/run.md", "hand edited\n");
    const result = check({ root, command: "bun run regen" });
    expect(result.ok).toBe(false);
    expect(result.problems).toHaveLength(1);
    const [p] = result.problems;
    expect(p.kind).toBe("differs");
    expect(p.path).toBe("out/nested/prompts/run.md");
    expect(p.source).toBe("plugin-src/demo/commands/run.md");
    expect(p.message).toContain("out/nested/prompts/run.md");
    expect(p.message).toContain("edit plugin-src/demo/commands/run.md");
    expect(p.message).toContain("bun run regen");
  });

  test("fails when an output is missing, naming the source and command", () => {
    generate({ root });
    rmSync(join(root, "out/flat/README.md"));
    const [p] = check({ root, command: "bun run regen" }).problems;
    expect(p.kind).toBe("missing");
    expect(p.path).toBe("out/flat/README.md");
    expect(p.source).toBe("plugin-src/demo/README.md");
    expect(p.message).toContain("out/flat/README.md is missing");
    expect(p.message).toContain("plugin-src/demo/README.md");
    expect(p.message).toContain("bun run regen");
  });

  test("fails on an orphan .md in a mapped output directory", () => {
    generate({ root });
    write("out/nested/docs/extra.md", "orphan");
    write("out/nested/extra.json", "{}");
    const [p, ...rest] = check({ root, command: "bun run regen" }).problems;
    expect(rest).toEqual([]);
    expect(p.kind).toBe("orphan");
    expect(p.path).toBe("out/nested/docs/extra.md");
    expect(p.source).toBe("plugin-src/demo");
    expect(p.message).toContain("out/nested/docs/extra.md has no source");
    expect(p.message).toContain("plugin-src/demo");
    expect(p.message).toContain("bun run regen");
  });

  test("reports every problem at once", () => {
    const result = check({ root });
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.kind)).toEqual([
      "missing",
      "missing",
      "missing",
      "missing",
    ]);
  });

  test("the default command is the plugin-gen script", () => {
    const [p] = check({ root }).problems;
    expect(p.message).toContain("bun run plugin-gen generate");
  });

  test("check never writes", () => {
    check({ root });
    expect(existsSync(join(root, "out"))).toBe(false);
  });
});

describe("lint hook and output paths", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "plugin-gen-lint-"));
    writeManifest(MANIFEST, "gen-lint");
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("pluginRoot functions receive the mapped path relative to out", () => {
    write("plugin-src/demo/a/b.md", "{% plugin_root %}");
    generate({ root });
    expect(readFileSync(join(root, "out/x/a/b.md"), "utf8")).toBe(
      "root(a/b.md)",
    );
  });

  test("a lint error throws naming the source file and line", () => {
    write("plugin-src/demo/a.md", "ERR");
    expect(() => generate({ root })).toThrow(
      /plugin-src\/demo\/a\.md:2: bad a\.md/,
    );
    expect(() => check({ root })).toThrow(/bad a\.md/);
  });

  test("lint warnings are returned and do not fail check", () => {
    write("plugin-src/demo/a.md", "WARN");
    const result = generate({ root });
    expect(result.warnings).toEqual([
      "plugin-src/demo/a.md: careful plugin-src/demo/a.md",
    ]);
    const checked = check({ root });
    expect(checked.ok).toBe(true);
    expect(checked.warnings).toEqual(result.warnings);
  });
});
