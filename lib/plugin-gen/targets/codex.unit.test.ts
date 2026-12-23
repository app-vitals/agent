/**
 * lib/plugin-gen/targets/codex.unit.test.ts
 *
 * Unit tests for the Codex target definition.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import {
  applyFrontmatter,
  check,
  generate,
  getTarget,
  PluginGenError,
  renderTemplate,
} from "../index.ts";
import codex, { CODEX_FORBIDDEN_STRINGS } from "./codex.ts";

const render = (template: string, outPath?: string): string =>
  renderTemplate(template, {
    target: "codex",
    file: "x.md",
    fragmentsRoot: "plugin-src",
    outPath,
  });

describe("codex tags", () => {
  test("is registered through the package entry", () => {
    expect(getTarget("codex")).toBe(codex);
  });

  test("config_dir, cmd, context_file, product and args", () => {
    expect(render("{% config_dir %}")).toBe(".codex/shipwright");
    expect(render("{% cmd shipwright:dev-task %}")).toBe(
      "$shipwright:dev-task",
    );
    expect(render("{% context_file %}")).toBe("AGENTS.md");
    expect(render("{% product %}")).toBe("Codex");
    expect(render("{% args %}")).toBe("the arguments the user gave");
  });

  test("golden: cmd renders $plugin:name for codex and /plugin:name for claude", () => {
    const sample = "Run {% cmd shipwright:review %}, then {% cmd demo:go %}.";
    const base = { file: "x.md", fragmentsRoot: "plugin-src" };
    expect(renderTemplate(sample, { ...base, target: "codex" })).toBe(
      "Run $shipwright:review, then $demo:go.",
    );
    expect(renderTemplate(sample, { ...base, target: "claude" })).toBe(
      "Run /shipwright:review, then /demo:go.",
    );
  });

  test("plugin_root without an output path throws", () => {
    expect(() => render("{% plugin_root %}")).toThrow(PluginGenError);
  });

  test("plugin_root is depth-aware at three depths", () => {
    expect(render("{% plugin_root %}", "README.md")).toBe(".");
    expect(render("{% plugin_root %}", "codex/a.md")).toBe("..");
    expect(render("{% plugin_root %}", "codex/skills/x/SKILL.md")).toBe(
      "../../..",
    );
    expect(render("{% plugin_root %}/r/a.md", "codex/skills/x/SKILL.md")).toBe(
      "../../../r/a.md",
    );
  });

  test("a path after plugin_root is mapped to its output location", () => {
    const at = "codex/skills/x/SKILL.md";
    expect(render("{% plugin_root %}/references/r.md.", at)).toBe(
      "../../../codex/references/r.md.",
    );
    expect(render("{% plugin_root %}/skills/y/SKILL.md", at)).toBe(
      "../../../codex/skills/y/SKILL.md",
    );
    expect(render("{% plugin_root %}/commands/go.md)", at)).toBe(
      "../../../codex/skills/go/SKILL.md)",
    );
    expect(render("{% plugin_root %}/scripts/a.sh", at)).toBe(
      "../../../scripts/a.sh",
    );
    expect(render("{% plugin_root %} x", at)).toBe("../../.. x");
  });

  test("the plugin-root-note fragment renders its line", () => {
    expect(render("{% include plugin-root-note %}", "a.md")).toBe(
      "Paths below are relative to this skill's directory.\n",
    );
  });
});

describe("codex path mapper", () => {
  test.each([
    ["skills/a/SKILL.md", "codex/skills/a/SKILL.md"],
    ["skills/a/extra/b.md", "codex/skills/a/extra/b.md"],
    ["references/r.md", "codex/references/r.md"],
    ["agents/helper.md", "codex/skills/helper/SKILL.md"],
    ["commands/go.md", "codex/skills/go/SKILL.md"],
    ["README.md", "codex/README.md"],
    ["agents/a/b.md", "agents/a/b.md"],
  ])("%s -> %s", (from, to) => {
    expect(codex.mapPath(from)).toBe(to);
  });

  test("fragments live in fragments/codex", () => {
    expect(codex.fragmentDir).toBe("fragments/codex");
  });
});

describe("codex frontmatter", () => {
  const fm = (body: string, outPath = "codex/skills/x/SKILL.md"): string =>
    applyFrontmatter(`---\n${body}\n---\nbody`, codex, "src.md", outPath);

  test.each([
    "argument-hint",
    "arguments",
    "allowed-tools",
    "model",
    "tools",
    "color",
  ])("drops %s with its continuation lines", (key) => {
    expect(fm(`name: x\n${key}:\n  - a\n  - b\ndescription: d`)).toBe(
      "---\nname: x\ndescription: d\n---\nbody",
    );
  });

  test("keeps other keys byte for byte", () => {
    expect(fm("name: x\ndescription: d\nlicense: MIT")).toBe(
      "---\nname: x\ndescription: d\nlicense: MIT\n---\nbody",
    );
  });

  test("name must equal the skill directory", () => {
    expect(() => fm("name: other\ndescription: d")).toThrow(
      /src\.md:2: .*must equal.*"x"/,
    );
  });

  test("name over 64 characters is rejected", () => {
    const name = "n".repeat(65);
    expect(() =>
      fm(`name: ${name}\ndescription: d`, `codex/skills/${name}/SKILL.md`),
    ).toThrow(/65 characters/);
    const ok = "n".repeat(64);
    expect(() =>
      fm(`name: ${ok}\ndescription: d`, `codex/skills/${ok}/SKILL.md`),
    ).not.toThrow();
  });

  test("description over 1024 characters is rejected, 1024 passes", () => {
    expect(() => fm(`name: x\ndescription: ${"d".repeat(1025)}`)).toThrow(
      /1025 characters/,
    );
    expect(() => fm(`name: x\ndescription: ${"d".repeat(1024)}`)).not.toThrow();
  });

  test("block scalar descriptions join their continuation lines", () => {
    const line = "w".repeat(600);
    expect(() => fm(`name: x\ndescription: |\n  ${line}\n  ${line}`)).toThrow(
      /1201 characters/,
    );
    expect(() =>
      fm(`name: x\ndescription: >\n  ${line}\n  short`),
    ).not.toThrow();
  });

  test("rules apply only to codex/skills/<dir>/SKILL.md outputs", () => {
    expect(() =>
      fm(
        "name: other\ndescription: " + "d".repeat(2000),
        "codex/references/a.md",
      ),
    ).not.toThrow();
  });
});

describe("codex lint", () => {
  const lint = (content: string, outPath = "codex/skills/x/SKILL.md") =>
    codex.lint?.({ content, outPath, file: "src.md" }) ?? [];

  test("errors when name or description is missing", () => {
    const issues = lint("---\nname: x\n---\nbody\n");
    expect(issues).toEqual([
      {
        level: "error",
        message: "SKILL.md frontmatter is missing description",
      },
    ]);
    expect(lint("no frontmatter\n").map((i) => i.level)).toEqual([
      "error",
      "error",
    ]);
  });

  test("a complete SKILL.md has no issues", () => {
    expect(lint("---\nname: x\ndescription: d\n---\nbody\n")).toEqual([]);
  });

  test("warns when over 500 lines, not at 500", () => {
    const head = "---\nname: x\ndescription: d\n---\n";
    const at = (n: number) => head + "l\n".repeat(n - 4);
    expect(lint(at(500))).toEqual([]);
    expect(lint(at(501))).toEqual([
      { level: "warn", message: "SKILL.md is 501 lines (over 500)" },
    ]);
  });

  test("ignores non-SKILL outputs", () => {
    expect(lint("nothing", "codex/references/a.md")).toEqual([]);
  });
});

describe("codex forbidden list", () => {
  test("lists the expected strings with no baseline", () => {
    expect(CODEX_FORBIDDEN_STRINGS).toEqual([
      "Claude",
      "CLAUDE.md",
      ".claude/",
      "CLAUDE_PLUGIN_ROOT",
      "subagent_type",
      "AskUserQuestion",
      "Agent tool",
      "run_in_background",
      "ScheduleWakeup",
      "claude -p",
      "SendMessage",
    ]);
    expect(codex.forbidden?.strings).toBe(CODEX_FORBIDDEN_STRINGS);
    expect(codex.forbidden?.baseline).toBeUndefined();
  });
});

describe("codex generate over a sample tree", () => {
  let root: string;
  const w = (rel: string, content: string): void => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "plugin-gen-codex-"));
    w(
      "plugin-src/plugin-gen.json",
      JSON.stringify({
        mappings: [{ src: "plugin-src/demo", out: "plug", target: "codex" }],
      }),
    );
    w(
      "plugin-src/fragments/codex/plugin-root-note.md",
      "Paths below are relative to this skill's directory.\n",
    );
    w(
      "plugin-src/demo/commands/go.md",
      "---\nname: go\ndescription: Go.\nargument-hint: <x>\nallowed-tools: Bash\n---\n{% include plugin-root-note %}\nRun {% plugin_root %}/scripts/a.sh, then {% cmd demo:next %} in {% config_dir %} ({% product %}, {% context_file %}, {% args %}).\n",
    );
    w(
      "plugin-src/demo/skills/deep/SKILL.md",
      "---\nname: deep\ndescription: Deep.\n---\nSee {% plugin_root %}/references/r.md\n",
    );
    w("plugin-src/demo/references/r.md", "ref {% plugin_root %}/x\n");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("produces skills with valid frontmatter and resolvable root paths", () => {
    const result = generate({ root });
    expect(result.written.sort()).toEqual([
      "plug/codex/references/r.md",
      "plug/codex/skills/deep/SKILL.md",
      "plug/codex/skills/go/SKILL.md",
    ]);
    const go = readFileSync(
      join(root, "plug/codex/skills/go/SKILL.md"),
      "utf8",
    );
    expect(go).toBe(
      "---\nname: go\ndescription: Go.\n---\nPaths below are relative to this skill's directory.\n\nRun ../../../scripts/a.sh, then $demo:next in .codex/shipwright (Codex, AGENTS.md, the arguments the user gave).\n",
    );
    // the relative root resolves to the plugin root from the file's directory
    expect(
      existsSync(
        join(root, "plug/codex/skills/go", "../../../codex/skills/go/SKILL.md"),
      ),
    ).toBe(true);
    // the deep skill's reference link resolves to the written reference
    const deep = readFileSync(
      join(root, "plug/codex/skills/deep/SKILL.md"),
      "utf8",
    );
    const link = /See (\S+)/.exec(deep)?.[1] ?? "";
    expect(link).toBe("../../../codex/references/r.md");
    expect(existsSync(join(root, "plug/codex/skills/deep", link))).toBe(true);
    expect(readFileSync(join(root, "plug/codex/references/r.md"), "utf8")).toBe(
      "ref ../../x\n",
    );
    for (const f of result.written) {
      const text = readFileSync(join(root, f), "utf8");
      for (const bad of CODEX_FORBIDDEN_STRINGS) {
        expect(text).not.toContain(bad);
      }
    }
    expect(check({ root }).ok).toBe(true);
  });

  test("a forbidden string in a source fails generate and check", () => {
    w(
      "plugin-src/demo/skills/deep/SKILL.md",
      "---\nname: deep\ndescription: Deep.\n---\nAsk Claude\n",
    );
    expect(() => generate({ root })).toThrow(/forbidden string "Claude"/);
    expect(check({ root }).forbidden?.length).toBe(1);
  });

  test("a SKILL.md without a description fails with a lint error", () => {
    w("plugin-src/demo/skills/deep/SKILL.md", "---\nname: deep\n---\nbody\n");
    expect(() => generate({ root })).toThrow(
      /skills\/deep\/SKILL\.md: SKILL\.md frontmatter is missing description/,
    );
  });

  test("an over-500-line SKILL.md generates with a warning", () => {
    w(
      "plugin-src/demo/skills/deep/SKILL.md",
      `---\nname: deep\ndescription: Deep.\n---\n${"line\n".repeat(600)}`,
    );
    const result = generate({ root });
    expect(result.warnings).toEqual([
      expect.stringContaining("SKILL.md is 604 lines (over 500)"),
    ]);
    expect(check({ root }).ok).toBe(true);
  });
});
