/**
 * lib/plugin-gen/targets/codex.ts
 *
 * The Codex target. Skills land under `codex/skills/<name>/SKILL.md`; agents
 * and commands become skills too. `{% plugin_root %}` is a relative path from
 * the output file's directory up to the plugin root, so it depends on depth.
 */

import { posix } from "node:path";
import {
  type FrontmatterEntry,
  FrontmatterError,
  type LintIssue,
  type PluginTarget,
} from "../engine.ts";

/** Strings that must not appear in codex output. No baseline: the list starts clean. */
export const CODEX_FORBIDDEN_STRINGS: string[] = [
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
];

const DROPPED_KEYS = new Set([
  "argument-hint",
  "arguments",
  "allowed-tools",
  "model",
  "tools",
  "color",
]);

const SKILL_PATH = /^codex\/skills\/([^/]+)\/SKILL\.md$/;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;
const MAX_LINES = 500;

/** Relative path from the output file's directory up to the plugin root. */
function pluginRoot(outPath: string): string {
  const depth = posix
    .dirname(outPath)
    .split("/")
    .filter((s) => s !== "" && s !== ".").length;
  return depth === 0 ? "." : Array(depth).fill("..").join("/");
}

function mapPath(relPath: string): string {
  if (relPath.startsWith("skills/")) return `codex/${relPath}`;
  if (relPath.startsWith("references/")) return `codex/${relPath}`;
  // A root README would collide with the claude rendering in a shared out dir.
  if (relPath === "README.md") return "codex/README.md";
  const single = /^(?:agents|commands)\/([^/]+)\.md$/.exec(relPath);
  if (single) return `codex/skills/${single[1]}/SKILL.md`;
  return relPath;
}

const BLOCK_INDICATOR = /^[|>][+-]?\d*$/;

/** The scalar text of an entry, with continuation lines joined by spaces. */
function scalarText(entry: FrontmatterEntry): string {
  const parts = [
    BLOCK_INDICATOR.test(entry.value) ? "" : entry.value,
    ...entry.lines.slice(1).map((l) => l.trim()),
  ].filter((p) => p !== "");
  return parts.join(" ").replace(/^(["'])(.*)\1$/, "$2");
}

const frontmatterFor: NonNullable<PluginTarget["frontmatterFor"]> =
  (ctx) => (entry) => {
    if (DROPPED_KEYS.has(entry.key)) return null;
    const skill = SKILL_PATH.exec(ctx.outPath);
    if (!skill) return entry;
    if (entry.key === "name") {
      const name = scalarText(entry);
      if (name !== skill[1]) {
        throw new FrontmatterError(
          `name "${name}" must equal its skill directory "${skill[1]}"`,
        );
      }
      if (name.length > MAX_NAME) {
        throw new FrontmatterError(
          `name is ${name.length} characters (max ${MAX_NAME})`,
        );
      }
    } else if (entry.key === "description") {
      const length = scalarText(entry).length;
      if (length > MAX_DESCRIPTION) {
        throw new FrontmatterError(
          `description is ${length} characters (max ${MAX_DESCRIPTION})`,
        );
      }
    }
    return entry;
  };

const lint: NonNullable<PluginTarget["lint"]> = ({ content, outPath }) => {
  if (!SKILL_PATH.test(outPath)) return [];
  const issues: LintIssue[] = [];
  const lines = content.split("\n");
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const keys = new Set<string>();
  if (end > 0) {
    for (const l of lines.slice(1, end)) {
      const m = /^([A-Za-z0-9_][\w-]*):/.exec(l);
      if (m) keys.add(m[1]);
    }
  }
  for (const key of ["name", "description"]) {
    if (!keys.has(key)) {
      issues.push({
        level: "error",
        message: `SKILL.md frontmatter is missing ${key}`,
      });
    }
  }
  const count = content.endsWith("\n") ? lines.length - 1 : lines.length;
  if (count > MAX_LINES) {
    issues.push({
      level: "warn",
      message: `SKILL.md is ${count} lines (over ${MAX_LINES})`,
    });
  }
  return issues;
};

const codex: PluginTarget = {
  name: "codex",
  tokens: {
    pluginRoot: ".",
    pluginRootFor: pluginRoot,
    configDir: ".codex/shipwright",
    command: (plugin, name) => `$${plugin}:${name}`,
    contextFile: "AGENTS.md",
    product: "Codex",
    args: "the arguments the user gave",
  },
  mapPath,
  fragmentDir: "fragments/codex",
  frontmatterFor,
  lint,
  forbidden: { strings: CODEX_FORBIDDEN_STRINGS },
};

export default codex;
