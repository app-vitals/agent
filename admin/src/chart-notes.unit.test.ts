import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

const notes = readFileSync(
  new URL("../../charts/agent-platform/templates/_notes.tpl", import.meta.url),
  "utf8",
);

describe("agent-platform chart notes", () => {
  it("names the credential for each runtime", () => {
    expect(notes).toContain("ANTHROPIC_API_KEY");
    expect(notes).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(notes).toContain("CODEX_API_KEY");
    expect(notes).not.toContain("deployment-wide Claude credentials");
  });
});
