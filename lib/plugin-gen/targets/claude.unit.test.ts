/**
 * lib/plugin-gen/targets/claude.unit.test.ts
 *
 * Unit tests for the Claude Code target definition.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { check, generate, getTarget, renderTemplate } from "../index.ts";
import claude from "./claude.ts";

const opts = { target: "claude", file: "x.md", fragmentsRoot: "/nonexistent" };

describe("claude target", () => {
  test("is registered through the package entry", () => {
    expect(getTarget("claude")).toBe(claude);
  });

  test("plugin_root renders the CLAUDE_PLUGIN_ROOT variable", () => {
    expect(renderTemplate("{% plugin_root %}/scripts/a.sh", opts)).toBe(
      `\${CLAUDE_PLUGIN_ROOT}/scripts/a.sh`,
    );
  });

  test("config_dir renders .claude/shipwright", () => {
    expect(renderTemplate("{% config_dir %}/x.json", opts)).toBe(
      ".claude/shipwright/x.json",
    );
  });

  test("cmd renders /<plugin>:<name>", () => {
    expect(renderTemplate("{% cmd shipwright:dev-task %}", opts)).toBe(
      "/shipwright:dev-task",
    );
  });

  test("the path mapper is identity", () => {
    expect(claude.mapPath("commands/dev-task.md")).toBe("commands/dev-task.md");
    expect(claude.mapPath("skills/a/SKILL.md")).toBe("skills/a/SKILL.md");
  });

  test("fragments live in fragments/claude", () => {
    expect(claude.fragmentDir).toBe("fragments/claude");
  });
});

describe("claude target value tags", () => {
  test("context_file renders CLAUDE.md", () => {
    expect(renderTemplate("{% context_file %}", opts)).toBe("CLAUDE.md");
  });

  test("product renders Claude Code", () => {
    expect(renderTemplate("{% product %}", opts)).toBe("Claude Code");
  });

  test("args renders $ARGUMENTS", () => {
    expect(renderTemplate("{% args %}", opts)).toBe("$ARGUMENTS");
  });

  test("the plugin-root-note fragment renders to nothing", () => {
    expect(
      renderTemplate("a{% include plugin-root-note %}b", {
        target: "claude",
        file: "x.md",
        fragmentsRoot: "plugin-src",
      }),
    ).toBe("ab");
  });

  test("plugin_root is the same string at every output depth", () => {
    for (const outPath of ["a.md", "skills/x/SKILL.md", "a/b/c/d.md"]) {
      expect(renderTemplate("{% plugin_root %}", { ...opts, outPath })).toBe(
        `\${CLAUDE_PLUGIN_ROOT}`,
      );
    }
  });
});

describe("claude golden output", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "plugin-gen-golden-"));
    const w = (rel: string, content: string): void => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), content);
    };
    w(
      "plugin-src/plugin-gen.json",
      JSON.stringify({
        mappings: [{ src: "plugin-src/demo", out: "out", target: "claude" }],
      }),
    );
    w("plugin-src/fragments/claude/note.md", "NOTE {% config_dir %}\n");
    w(
      "plugin-src/demo/skills/s/SKILL.md",
      "---\nname: s\ndescription: d\nallowed-tools: Bash\nmodel: x\n---\nRun {% plugin_root %}/bin/a via {% cmd demo:go %}.\n{% include note %}\n",
    );
    w(
      "plugin-src/demo/commands/go.md",
      "---\nargument-hint: <x>\n---\nUse {% product %} with {% context_file %}; {% args %}.\n{% include plugin-root-note %}",
    );
    w("plugin-src/fragments/claude/plugin-root-note.md", "");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("renders exact expected output with frontmatter untouched", () => {
    const result = generate({ root });
    expect(result.written.sort()).toEqual([
      "out/commands/go.md",
      "out/skills/s/SKILL.md",
    ]);
    expect(result.warnings).toEqual([]);
    expect(readFileSync(join(root, "out/skills/s/SKILL.md"), "utf8")).toBe(
      "---\nname: s\ndescription: d\nallowed-tools: Bash\nmodel: x\n---\nRun ${CLAUDE_PLUGIN_ROOT}/bin/a via /demo:go.\nNOTE .claude/shipwright\n\n",
    );
    expect(readFileSync(join(root, "out/commands/go.md"), "utf8")).toBe(
      "---\nargument-hint: <x>\n---\nUse Claude Code with CLAUDE.md; $ARGUMENTS.\n",
    );
    expect(check({ root }).ok).toBe(true);
  });
});
