/**
 * Content test for the Codex rendering of RUNTIME.md (generated from
 * plugin-src/workspace by `bun run plugin-gen generate`). Its Claude twin is
 * runtime/workspace/RUNTIME.md.template.content.test.ts.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CODEX_FORBIDDEN_STRINGS } from "../../lib/plugin-gen/targets/codex.ts";

const rendered = readFileSync(
  join(import.meta.dir, "RUNTIME.md.template"),
  "utf8",
);
const waiting = rendered.slice(rendered.indexOf("### Waiting and Polling"));

describe("Codex RUNTIME.md rendering", () => {
  it("has no Claude-only strings", () => {
    for (const s of CODEX_FORBIDDEN_STRINGS) expect(rendered).not.toContain(s);
  });

  it("has a native waiting section: run exits when the turn ends", () => {
    expect(waiting).toContain("Codex run");
    expect(waiting.toLowerCase()).toContain("turn ends");
  });

  it("says requested subagents are waited for, so no background pitfall", () => {
    expect(waiting.toLowerCase()).toContain("subagents");
    expect(waiting.toLowerCase()).toContain("waits for them");
    expect(waiting).not.toContain("run_in_background");
  });

  it("keeps the blocking-loop and Actions API polling guidance", () => {
    expect(waiting).toContain("until <condition-check-command>");
    expect(waiting).toContain("actions/runs");
  });

  it("asks clarifying questions as plain text", () => {
    expect(rendered.toLowerCase()).toContain("plain text");
  });
});
