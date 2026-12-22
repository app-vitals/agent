/**
 * plugins/agent-platform/codex.content.test.ts
 *
 * Guards the generated Codex rendering of agent-platform: the three skills
 * exist, none carries a Claude-specific string, and the Slack MCP tool name
 * survives.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODEX_FORBIDDEN_STRINGS } from "../../lib/plugin-gen/targets/codex.ts";

const ROOT = import.meta.dir;
const CODEX = join(ROOT, "codex");
const SKILLS = ["agent-admin", "investigate-cron", "slack-say"];

function read(rel: string): string {
  return readFileSync(join(CODEX, rel), "utf8");
}

describe("agent-platform Codex rendering", () => {
  test("renders exactly the three skills", () => {
    expect(readdirSync(join(CODEX, "skills")).sort()).toEqual(SKILLS);
    for (const name of SKILLS) {
      expect(existsSync(join(CODEX, "skills", name, "SKILL.md")), name).toBe(
        true,
      );
    }
  });

  test.each([...SKILLS.map((n) => `skills/${n}/SKILL.md`), "README.md"])(
    "%s has no Claude-specific strings",
    (rel) => {
      const text = read(rel);
      for (const forbidden of CODEX_FORBIDDEN_STRINGS) {
        expect(text.includes(forbidden), `${rel}: ${forbidden}`).toBe(false);
      }
    },
  );

  test.each(SKILLS)("%s frontmatter name matches its directory", (name) => {
    expect(read(`skills/${name}/SKILL.md`)).toMatch(
      new RegExp(`^---\\nname: ${name}\\n`),
    );
  });

  test("slack-say keeps the MCP tool name", () => {
    expect(read("skills/slack-say/SKILL.md")).toContain(
      "mcp__proxy__slack__post_message",
    );
  });

  test("investigate-cron points at Codex rollout transcripts", () => {
    const text = read("skills/investigate-cron/SKILL.md");
    expect(text).toContain("sessions/YYYY/MM/DD/rollout-");
  });

  test("investigate-cron parses Codex rollout entries, not Claude's shape", () => {
    const text = read("skills/investigate-cron/SKILL.md");
    expect(text).not.toContain("entry.get('type') != 'user'");
    expect(text).not.toContain("entry.get('message', {})");
    expect(text).not.toContain("tool_use");
    expect(text).toContain("entry.get('payload')");
    expect(text).toContain("'response_item'");
  });

  test("investigate-cron initial prompt skips injected context and prefers the cron prompt", () => {
    const text = read("skills/investigate-cron/SKILL.md");
    for (const prefix of [
      "'<environment_context>'",
      "'<user_instructions>'",
      "'# AGENTS.md instructions'",
    ]) {
      expect(text, prefix).toContain(prefix);
    }
    expect(text).toContain(
      "'[Cron job:' in text and '[Cron job:' not in initial_prompt",
    );
  });

  test("README installs through the codex CLI", () => {
    expect(read("README.md")).toContain(
      "codex plugin add agent-platform@app-vitals-agent",
    );
  });
});
