/**
 * plugins/agent-platform/skills/slack-say/slack-say.content.test.ts
 *
 * Content test: the slack-say skill drives the proxy post tool directly.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");

describe("slack-say skill", () => {
  test("names the proxy post tool", () => {
    expect(SKILL).toContain("mcp__proxy__slack__post_message");
  });

  test("passes channel and thread_ts explicitly from env", () => {
    expect(SKILL).toMatch(/`channel`[^\n]*`SLACK_CHANNEL_ID`/);
    expect(SKILL).toMatch(/`thread_ts`[^\n]*`SLACK_THREAD_TS`/);
  });

  test("states the no-channel behavior", () => {
    expect(SKILL).toMatch(
      /`SLACK_CHANNEL_ID` empty or unset[^\n]*skip the post/,
    );
  });

  test("documents the allowedTools requirement", () => {
    expect(SKILL).toContain("allowedTools");
    expect(SKILL).toContain("toolAllowlist");
  });

  test("no longer references the script", () => {
    expect(SKILL).not.toContain("slack-say.ts");
    expect(SKILL).not.toContain("bun run");
  });
});
