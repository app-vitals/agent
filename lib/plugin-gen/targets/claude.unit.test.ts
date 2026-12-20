/**
 * lib/plugin-gen/targets/claude.unit.test.ts
 *
 * Unit tests for the Claude Code target definition.
 */

import { describe, expect, test } from "bun:test";
import { getTarget, renderTemplate } from "../index.ts";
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
