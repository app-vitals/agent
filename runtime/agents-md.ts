/**
 * runtime/agents-md.ts
 *
 * Codex reads `AGENTS.md` (no `@` imports), so the workspace instruction file
 * is assembled whole at the start of every Codex run from the same parts, in
 * the same order, that `CLAUDE.md` imports: RUNTIME, SOUL, IDENTITY,
 * BOOTSTRAP (when present), SPECIALTY, then VOICE. The workspace `CLAUDE.md`
 * follows them: its `@` imports are inlined or dropped (parts are already
 * included), and its remaining prose, such as the `<untrusted>`-content rule
 * and sections the agent added, is kept. The file is rebuilt each run, so an
 * edit to SOUL.md or CLAUDE.md applies on the next run.
 *
 * `$CODEX_HOME/AGENTS.md` is separate: seeded empty once for the agent's own
 * persistent instructions and never regenerated.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seedFile } from "./setup.ts";

/** Codex's default `project_doc_max_bytes`. */
export const DEFAULT_PROJECT_DOC_MAX_BYTES: number = 32768;

/** A warning is logged once the assembled file passes this share of the limit. */
export const PROJECT_DOC_WARN_RATIO: number = 0.8;

/** The parts, in assembly order. BOOTSTRAP is skipped when the file is absent. */
export const AGENTS_MD_PARTS: readonly string[] = [
  "RUNTIME.md",
  "SOUL.md",
  "IDENTITY.md",
  "BOOTSTRAP.md",
  "SPECIALTY.md",
  "VOICE.md",
];

export const AGENTS_MD_HEADER: string = `<!-- GENERATED FILE: rebuilt at the start of every run, so edits here are lost.
Edit SOUL.md, IDENTITY.md, SPECIALTY.md, VOICE.md or CLAUDE.md in this directory instead.
For your own persistent instructions, edit AGENTS.md in $CODEX_HOME. -->`;

/** Claude tier names mapped to the full Codex model slugs `spawn_agent` accepts. */
export const MODEL_TIERS: Readonly<Record<string, string>> = {
  haiku: "gpt-6-luna",
  sonnet: "gpt-6.2-sol",
  opus: "gpt-6.3-astra",
};

/** The AGENTS.md section that tells Codex how to resolve a model tier name. */
export const MODEL_TIERS_SECTION: string = [
  "## Model tiers",
  "",
  "| Tier | Codex model slug |",
  "| --- | --- |",
  ...Object.entries(MODEL_TIERS).map(([tier, slug]) => `| ${tier} | ${slug} |`),
  "",
  "A full model slug passes through unchanged; a tier name is looked up in this table. `spawn_agent` accepts only full slugs and rejects tier names such as sol, astra, opus and sonnet as unknown.",
].join("\n");

/** A line that is only an `@path.md` import, which Codex would show as literal text. */
const IMPORT_LINE = /^[ \t]*@(\S+\.md)[ \t]*$/;

function stripImports(content: string): string {
  return content
    .split("\n")
    .filter((line) => !IMPORT_LINE.test(line))
    .join("\n");
}

/**
 * Replaces each `@path.md` import line with the imported file's content, one
 * level deep (imports inside the inlined file are stripped, not followed).
 * Imports of an assembled part are stripped since that part is already
 * included; a missing or empty imported file simply drops the line. This
 * keeps context such as the `@USER.md` / `@TEAM.md` lines bootstrap adds to
 * IDENTITY.md.
 */
function inlineImports(
  content: string,
  workspaceDir: string,
  read: (absPath: string) => string | null,
  seen: Set<string> = new Set(),
): string {
  const out: string[] = [];
  for (const line of content.split("\n")) {
    const rel = IMPORT_LINE.exec(line)?.[1];
    if (rel === undefined) {
      out.push(line);
      continue;
    }
    if (AGENTS_MD_PARTS.includes(rel) || seen.has(rel)) continue;
    seen.add(rel);
    const imported = read(join(workspaceDir, rel));
    if (imported === null) continue;
    const body = stripImports(imported).trim();
    if (body !== "") out.push(body);
  }
  return out.join("\n");
}

export interface AssembleAgentsMdOptions {
  workspaceDir: string;
  /**
   * RUNTIME.md content. The workspace copy is rendered for Claude, so callers
   * pass the Codex rendering; when absent the workspace copy is used.
   */
  runtimeMd?: string;
  /** Returns file content, or null when missing. Injected for tests. */
  readFile?: (absPath: string) => string | null;
}

function readOrNull(absPath: string): string | null {
  try {
    return readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

/** Builds the AGENTS.md text: header, each present, non-empty part, then CLAUDE.md's prose, then the Model tiers section. */
export function assembleAgentsMd(opts: AssembleAgentsMdOptions): string {
  const read = opts.readFile ?? readOrNull;
  const sections: string[] = [AGENTS_MD_HEADER];
  const seen = new Set<string>();
  for (const name of AGENTS_MD_PARTS) {
    const raw =
      name === "RUNTIME.md" && opts.runtimeMd !== undefined
        ? opts.runtimeMd
        : read(join(opts.workspaceDir, name));
    if (raw === null) continue;
    const body = inlineImports(raw, opts.workspaceDir, read, seen).trim();
    if (body !== "") sections.push(body);
  }
  const claude = read(join(opts.workspaceDir, "CLAUDE.md"));
  if (claude !== null) {
    const body = inlineImports(claude, opts.workspaceDir, read, seen).trim();
    if (body !== "") sections.push(body);
  }
  sections.push(MODEL_TIERS_SECTION);
  return `${sections.join("\n\n")}\n`;
}

export interface WriteAgentsMdOptions extends AssembleAgentsMdOptions {
  maxBytes?: number;
  warn?: (message: string) => void;
}

/**
 * Assembles and writes `<workspaceDir>/AGENTS.md`, warning when it passes
 * about 80% of `project_doc_max_bytes` (Codex truncates past the limit).
 * Returns the byte size written.
 */
export function writeAgentsMd(opts: WriteAgentsMdOptions): number {
  const content = assembleAgentsMd(opts);
  const bytes = Buffer.byteLength(content, "utf8");
  const max = opts.maxBytes ?? DEFAULT_PROJECT_DOC_MAX_BYTES;
  if (bytes > max * PROJECT_DOC_WARN_RATIO) {
    (opts.warn ?? ((m) => console.warn(m)))(
      `[agents-md] AGENTS.md is ${bytes} bytes, over ${Math.round(PROJECT_DOC_WARN_RATIO * 100)}% of project_doc_max_bytes (${max}); Codex truncates past the limit`,
    );
  }
  const path = join(opts.workspaceDir, "AGENTS.md");
  if (!existsSync(path) || readFileSync(path, "utf8") !== content) {
    writeFileSync(path, content, "utf8");
  }
  return bytes;
}

/** Seeds an empty `$CODEX_HOME/AGENTS.md` once; an existing file is never touched. */
export function seedCodexGlobalAgentsMd(codexHome: string): void {
  mkdirSync(codexHome, { recursive: true });
  seedFile(join(codexHome, "AGENTS.md"), "");
}
