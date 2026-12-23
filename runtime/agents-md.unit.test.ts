import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENTS_MD_HEADER,
  assembleAgentsMd,
  MODEL_TIERS,
  MODEL_TIERS_SECTION,
  seedCodexGlobalAgentsMd,
  writeAgentsMd,
} from "./agents-md.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agents-md-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function put(name: string, content: string): void {
  writeFileSync(join(dir, name), content);
}

function seedAll(): void {
  put("RUNTIME.md", "RUNTIME-BODY\n\n@VOICE.md\n");
  put("SOUL.md", "SOUL-BODY");
  put("IDENTITY.md", "IDENTITY-BODY");
  put("BOOTSTRAP.md", "BOOTSTRAP-BODY");
  put("SPECIALTY.md", "SPECIALTY-BODY");
  put("VOICE.md", "VOICE-BODY");
}

describe("assembleAgentsMd", () => {
  test("orders RUNTIME, SOUL, IDENTITY, BOOTSTRAP, SPECIALTY, VOICE after the header", () => {
    seedAll();
    const out = assembleAgentsMd({ workspaceDir: dir });
    const at = [
      AGENTS_MD_HEADER,
      "RUNTIME-BODY",
      "SOUL-BODY",
      "IDENTITY-BODY",
      "BOOTSTRAP-BODY",
      "SPECIALTY-BODY",
      "VOICE-BODY",
    ].map((s) => out.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(out.startsWith(AGENTS_MD_HEADER)).toBe(true);
  });

  test("omits BOOTSTRAP when absent and empty SPECIALTY", () => {
    seedAll();
    rmSync(join(dir, "BOOTSTRAP.md"));
    put("SPECIALTY.md", "");
    const out = assembleAgentsMd({ workspaceDir: dir });
    expect(out).not.toContain("BOOTSTRAP-BODY");
    expect(out).not.toMatch(/\n{3,}/);
  });

  test("never contains an @ import line", () => {
    seedAll();
    put("SOUL.md", "SOUL-BODY\n@IDENTITY.md\n  @BOOTSTRAP.md");
    const out = assembleAgentsMd({ workspaceDir: dir });
    expect(out).not.toMatch(/^\s*@\S+\.md\s*$/m);
    expect(out).toContain("SOUL-BODY");
  });

  test("inlines @USER.md / @TEAM.md imports one level deep", () => {
    seedAll();
    put("IDENTITY.md", "IDENTITY-BODY\n\n@USER.md\n@TEAM.md\n");
    put("USER.md", "USER-BODY\n@NESTED.md\n");
    put("TEAM.md", "TEAM-BODY");
    put("NESTED.md", "NESTED-BODY");
    const out = assembleAgentsMd({ workspaceDir: dir });
    const at = [
      "IDENTITY-BODY",
      "USER-BODY",
      "TEAM-BODY",
      "BOOTSTRAP-BODY",
    ].map((s) => out.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(out).not.toContain("NESTED-BODY");
    expect(out).not.toMatch(/^\s*@\S+\.md\s*$/m);
  });

  test("drops an import whose file is missing and does not duplicate parts", () => {
    seedAll();
    put("IDENTITY.md", "IDENTITY-BODY\n@USER.md\n");
    const out = assembleAgentsMd({ workspaceDir: dir });
    expect(out).toContain("IDENTITY-BODY");
    expect(out).not.toContain("@USER.md");
    expect(out.split("VOICE-BODY").length - 1).toBe(1);
  });

  test("appends CLAUDE.md prose after the parts, dropping part imports", () => {
    seedAll();
    put(
      "CLAUDE.md",
      "@RUNTIME.md\n@SOUL.md\n@IDENTITY.md\n@BOOTSTRAP.md\n@SPECIALTY.md\n\nUNTRUSTED-RULE\n",
    );
    const out = assembleAgentsMd({ workspaceDir: dir });
    expect(out).toContain("UNTRUSTED-RULE");
    expect(out.indexOf("UNTRUSTED-RULE")).toBeGreaterThan(
      out.indexOf("VOICE-BODY"),
    );
    for (const b of ["SOUL-BODY", "IDENTITY-BODY", "SPECIALTY-BODY"]) {
      expect(out.split(b).length - 1).toBe(1);
    }
    expect(out).not.toMatch(/^\s*@\S+\.md\s*$/m);
  });

  test("does not repeat a file already inlined by a part", () => {
    seedAll();
    put("IDENTITY.md", "IDENTITY-BODY\n@USER.md\n");
    put("USER.md", "USER-BODY");
    put("CLAUDE.md", "@USER.md\n\nEXTRA-SECTION");
    const out = assembleAgentsMd({ workspaceDir: dir });
    expect(out.split("USER-BODY").length - 1).toBe(1);
    expect(out).toContain("EXTRA-SECTION");
  });

  test("tolerates a missing CLAUDE.md", () => {
    seedAll();
    const out = assembleAgentsMd({ workspaceDir: dir });
    expect(out.endsWith(`VOICE-BODY\n\n${MODEL_TIERS_SECTION}\n`)).toBe(true);
  });

  test("appends the Model tiers section after CLAUDE.md prose", () => {
    seedAll();
    put("CLAUDE.md", "CLAUDE-PROSE");
    const out = assembleAgentsMd({ workspaceDir: dir });
    expect(out.indexOf("CLAUDE-PROSE")).toBeLessThan(
      out.indexOf("## Model tiers"),
    );
    expect(out.split("## Model tiers").length - 1).toBe(1);
  });

  test("MODEL_TIERS maps each Claude tier to a Codex slug", () => {
    expect(MODEL_TIERS).toEqual({
      haiku: "gpt-6-luna",
      sonnet: "gpt-6.2-sol",
      opus: "gpt-6.3-astra",
    });
  });

  test("section lists every tier and explains pass-through", () => {
    for (const [tier, slug] of Object.entries(MODEL_TIERS)) {
      expect(MODEL_TIERS_SECTION).toContain(`| ${tier} | ${slug} |`);
    }
    expect(MODEL_TIERS_SECTION).toContain("passes through unchanged");
    expect(MODEL_TIERS_SECTION).toContain("looked up in this table");
  });

  test("header says it is generated each run and what to edit", () => {
    expect(AGENTS_MD_HEADER).toContain("every run");
    expect(AGENTS_MD_HEADER).toContain("SOUL.md");
    expect(AGENTS_MD_HEADER).toContain("$CODEX_HOME");
  });

  test("runtimeMd overrides the workspace RUNTIME.md", () => {
    seedAll();
    const out = assembleAgentsMd({
      workspaceDir: dir,
      runtimeMd: "CODEX-RUNTIME",
    });
    expect(out).toContain("CODEX-RUNTIME");
    expect(out).not.toContain("RUNTIME-BODY");
  });
});

describe("writeAgentsMd", () => {
  test("rebuilds each run so a SOUL.md edit applies next run", () => {
    seedAll();
    writeAgentsMd({ workspaceDir: dir });
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toContain("SOUL-BODY");
    put("SOUL.md", "SOUL-EDITED");
    writeAgentsMd({ workspaceDir: dir });
    const out = readFileSync(join(dir, "AGENTS.md"), "utf8");
    expect(out).toContain("SOUL-EDITED");
    expect(out).not.toContain("SOUL-BODY");
  });

  test("does not touch CLAUDE.md", () => {
    seedAll();
    put("CLAUDE.md", "@SOUL.md\n");
    writeAgentsMd({ workspaceDir: dir });
    expect(readFileSync(join(dir, "CLAUDE.md"), "utf8")).toBe("@SOUL.md\n");
  });

  test("size warning counts the Model tiers section", () => {
    seedAll();
    const size = writeAgentsMd({ workspaceDir: dir, maxBytes: 100000 });
    expect(size).toBe(
      Buffer.byteLength(assembleAgentsMd({ workspaceDir: dir }), "utf8"),
    );
    expect(size).toBeGreaterThan(Buffer.byteLength(MODEL_TIERS_SECTION));
    const warnings: string[] = [];
    // Below the limit only because the section is counted.
    const bare = size - Buffer.byteLength(`\n\n${MODEL_TIERS_SECTION}`);
    writeAgentsMd({
      workspaceDir: dir,
      maxBytes: Math.floor(bare / 0.8) + 1,
      warn: (m) => warnings.push(m),
    });
    expect(warnings).toHaveLength(1);
  });

  test("warns past 80% of project_doc_max_bytes and not below", () => {
    seedAll();
    const warnings: string[] = [];
    const size = writeAgentsMd({
      workspaceDir: dir,
      maxBytes: 100000,
      warn: (m) => warnings.push(m),
    });
    expect(warnings).toEqual([]);
    // Limit chosen so the file sits just above 80%.
    writeAgentsMd({
      workspaceDir: dir,
      maxBytes: Math.floor(size / 0.8) - 1,
      warn: (m) => warnings.push(m),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("project_doc_max_bytes");
    // Exactly at 80% does not warn.
    writeAgentsMd({
      workspaceDir: dir,
      maxBytes: size / 0.8,
      warn: (m) => warnings.push(m),
    });
    expect(warnings).toHaveLength(1);
  });
});

describe("seedCodexGlobalAgentsMd", () => {
  test("seeds an empty file once and never overwrites it", () => {
    const home = join(dir, "codex-home");
    seedCodexGlobalAgentsMd(home);
    expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe("");
    writeFileSync(join(home, "AGENTS.md"), "my notes");
    seedCodexGlobalAgentsMd(home);
    expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe("my notes");
  });
});
