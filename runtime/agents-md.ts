/**
 * runtime/agents-md.ts
 *
 * Codex reads `AGENTS.md` (no `@` imports), so the workspace instruction file
 * is assembled whole at the start of every Codex run from the same parts, in
 * the same order, that `CLAUDE.md` imports: RUNTIME, SOUL, IDENTITY,
 * BOOTSTRAP (when present), SPECIALTY, then VOICE. The file is rebuilt each
 * run, so an edit to SOUL.md applies on the next run.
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
Edit SOUL.md, IDENTITY.md, SPECIALTY.md or VOICE.md in this directory instead.
For your own persistent instructions, edit AGENTS.md in $CODEX_HOME. -->`;

/** A line that is only an `@path.md` import, which Codex would show as literal text. */
const IMPORT_LINE = /^[ \t]*@\S+\.md[ \t]*$/;

function stripImports(content: string): string {
  return content
    .split("\n")
    .filter((line) => !IMPORT_LINE.test(line))
    .join("\n");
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

/** Builds the AGENTS.md text: header, then each present, non-empty part. */
export function assembleAgentsMd(opts: AssembleAgentsMdOptions): string {
  const read = opts.readFile ?? readOrNull;
  const sections: string[] = [AGENTS_MD_HEADER];
  for (const name of AGENTS_MD_PARTS) {
    const raw =
      name === "RUNTIME.md" && opts.runtimeMd !== undefined
        ? opts.runtimeMd
        : read(join(opts.workspaceDir, name));
    if (raw === null) continue;
    const body = stripImports(raw).trim();
    if (body !== "") sections.push(body);
  }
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
