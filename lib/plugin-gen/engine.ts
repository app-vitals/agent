/**
 * lib/plugin-gen/engine.ts
 *
 * Provider-neutral template engine for plugin markdown, plus the target
 * registry. A neutral source file uses a closed set of tags:
 *
 *   {% plugin_root %}            the target's plugin root (may depend on the output depth;
 *                                then a path right after it is mapped through mapPath)
 *   {% cmd <plugin>:<name> %}    the target's form for invoking a command
 *   {% config_dir %}             the target's config directory
 *   {% context_file %}           the target's agent context file name
 *   {% product %}                the target's product name
 *   {% args %}                   the target's placeholder for user arguments
 *   {% include <name> %}         fragments/<target>/<name>.md, rendered too
 *
 * Any other `{%` is an error that names the file and line. Frontmatter is
 * plain text and passes through untouched unless the target opts in with the
 * optional `frontmatter` hook (see `applyFrontmatter`). Everything
 * target-specific lives in a registered PluginTarget.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Values a target substitutes for the value tags. */
export interface PluginTargetTokens {
  /** Rendered for `{% plugin_root %}` when `pluginRootFor` is absent. */
  pluginRoot: string;
  /**
   * Optional depth-aware form of `pluginRoot`: receives the mapped output
   * path relative to the mapping's `out` dir (the plugin root) and takes
   * precedence over `pluginRoot`.
   */
  pluginRootFor?: (outPath: string) => string;
  /** Rendered for `{% config_dir %}`. */
  configDir: string;
  /** Rendered for `{% cmd <plugin>:<name> %}`. */
  command: (plugin: string, name: string) => string;
  /** Rendered for `{% context_file %}`. Using the tag when absent is an error. */
  contextFile?: string;
  /** Rendered for `{% product %}`. Using the tag when absent is an error. */
  product?: string;
  /** Rendered for `{% args %}`. Using the tag when absent is an error. */
  args?: string;
}

/** A generation target. Every target, the first included, has this shape. */
export interface PluginTarget {
  /** Lowercase letters, digits and dashes. Manifests refer to it by name. */
  name: string;
  tokens: PluginTargetTokens;
  /**
   * Maps a source path (relative to the mapping's `src`, `/`-separated) to
   * the output path (relative to the mapping's `out`).
   */
  mapPath: (relPath: string) => string;
  /** Include fragment directory, relative to the manifest dir: `fragments/<name>`. */
  fragmentDir: string;
  /**
   * Optional per-entry frontmatter hook, run on rendered output. Absent means
   * frontmatter passes through byte for byte.
   */
  frontmatter?: FrontmatterHook;
  /**
   * Optional factory form of `frontmatter` for hooks that need the file being
   * rendered. Takes precedence over `frontmatter`.
   */
  frontmatterFor?: (ctx: FrontmatterContext) => FrontmatterHook;
  /**
   * Optional forbidden-string check, run by generate and check on rendered
   * output. Absent means no check.
   */
  forbidden?: ForbiddenConfig;
  /**
   * Optional lint hook, run on rendered output after the frontmatter hook.
   * Errors fail generation; warnings are reported but do not fail.
   */
  lint?: LintHook;
}

/** One finding from a target's lint hook. */
export interface LintIssue {
  level: "error" | "warn";
  message: string;
  line?: number;
}

export interface LintContext {
  content: string;
  /** Mapped output path relative to the mapping's `out` dir. */
  outPath: string;
  /** Source file label. */
  file: string;
}

export type LintHook = (ctx: LintContext) => LintIssue[];

/** Context passed to a frontmatter hook as its second argument. */
export interface FrontmatterContext {
  file: string;
  outPath: string;
}

/** One top-level frontmatter key with its raw value. */
export interface FrontmatterEntry {
  key: string;
  /** Text after `key:`, trimmed. Empty for a block value (the lines follow). */
  value: string;
  /** 1-based line of the key within the rendered file. */
  line: number;
  /** The key line plus any continuation lines, verbatim. */
  lines: string[];
}

/**
 * Called once per top-level frontmatter entry. Return the entry unchanged to
 * keep it, `null` to drop it, or `{...entry, value}` to rewrite it as the
 * single line `key: value`. Throw `FrontmatterError` to reject the entry; the
 * engine reports it with the file and line.
 */
export type FrontmatterHook = (
  entry: FrontmatterEntry,
) => FrontmatterEntry | null;

/** Thrown from a frontmatter hook; the engine adds `<file>:<line>`. */
export class FrontmatterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrontmatterError";
  }
}

export interface ForbiddenConfig {
  /** Literal strings that must not appear in the target's generated output. */
  strings: string[];
  /**
   * Baseline (ratchet) file of known violations, relative to the repo root.
   * JSON: `{"violations": [{"path", "string", "count"}]}`. Occurrences up to
   * `count` are tolerated; more fails, and fewer fails too, so the baseline
   * can only shrink.
   */
  baseline?: string;
}

/** Raised for template, target and manifest errors; the message is user-facing. */
export class PluginGenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginGenError";
  }
}

const TARGET_NAME = /^[a-z0-9][a-z0-9-]*$/;
const COMMAND_REF = /^([A-Za-z0-9][\w-]*):([A-Za-z0-9][\w-]*)$/;
const FRAGMENT_NAME = /^[A-Za-z0-9][\w-]*$/;
const TAGS = [
  "plugin_root",
  "cmd",
  "config_dir",
  "context_file",
  "product",
  "args",
  "include",
];

const registry = new Map<string, PluginTarget>();

/**
 * Registers a target. Re-registering the same object is a no-op; a different
 * definition under a taken name throws.
 */
export function registerTarget(target: PluginTarget): void {
  if (!TARGET_NAME.test(target.name)) {
    throw new PluginGenError(
      `target name "${target.name}" must be lowercase letters, digits and dashes`,
    );
  }
  if (target.fragmentDir !== `fragments/${target.name}`) {
    throw new PluginGenError(
      `target "${target.name}": fragmentDir must be "fragments/${target.name}", got "${target.fragmentDir}"`,
    );
  }
  const { tokens } = target;
  if (
    typeof tokens?.pluginRoot !== "string" ||
    typeof tokens.configDir !== "string" ||
    typeof tokens.command !== "function" ||
    typeof target.mapPath !== "function"
  ) {
    throw new PluginGenError(
      `target "${target.name}": tokens.pluginRoot and tokens.configDir must be strings, tokens.command and mapPath functions`,
    );
  }
  if (target.forbidden?.strings.some((x) => x === "")) {
    throw new PluginGenError(
      `target "${target.name}": forbidden.strings must not contain an empty string`,
    );
  }
  const existing = registry.get(target.name);
  if (existing === target) return;
  if (existing) {
    throw new PluginGenError(
      `target "${target.name}" is already registered with a different definition`,
    );
  }
  registry.set(target.name, target);
}

/** Names of all registered targets, sorted. */
export function listTargets(): string[] {
  return [...registry.keys()].sort();
}

/** Returns a registered target or throws, listing the registered names. */
export function getTarget(name: string): PluginTarget {
  const target = registry.get(name);
  if (!target) {
    const known = listTargets();
    throw new PluginGenError(
      `unknown target "${name}"; registered targets: ${known.length ? known.join(", ") : "(none)"}`,
    );
  }
  return target;
}

export interface RenderOptions {
  /** A registered target name, or a target definition. */
  target: string | PluginTarget;
  /** Label for the template in error messages (`<file>:<line>`). */
  file: string;
  /** Directory holding `fragments/<target>/`; also the prefix of fragment labels in errors. */
  fragmentsRoot: string;
  /** Base for resolving a relative `fragmentsRoot`. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Mapped output path relative to the plugin root; needed when `pluginRootFor` is set. */
  outPath?: string;
}

/** Renders a neutral template for one target. Throws PluginGenError on any bad tag. */
export function renderTemplate(
  template: string,
  options: RenderOptions,
): string {
  const target =
    typeof options.target === "string"
      ? getTarget(options.target)
      : options.target;
  return renderWith(template, options.file, {
    target,
    fragmentsRoot: options.fragmentsRoot,
    cwd: options.cwd ?? process.cwd(),
    stack: [options.file],
    outPath: options.outPath,
  });
}

interface RenderState {
  target: PluginTarget;
  fragmentsRoot: string;
  cwd: string;
  stack: string[];
  outPath?: string;
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/**
 * A source path written right after `{% plugin_root %}` (`/references/r.md`).
 * For a depth-aware target it is rewritten through `mapPath`, so a link to a
 * relocated file points at its output. Trailing dots are sentence punctuation.
 */
const ROOT_PATH = /^\/([\w-]+(?:[./][\w-]+)*)/;

function renderWith(
  template: string,
  file: string,
  state: RenderState,
): string {
  let out = "";
  let pos = 0;
  for (;;) {
    const open = template.indexOf("{%", pos);
    if (open === -1) return out + template.slice(pos);
    out += template.slice(pos, open);
    const where = `${file}:${lineAt(template, open)}`;
    const close = template.indexOf("%}", open + 2);
    if (close === -1) {
      throw new PluginGenError(`${where}: unterminated tag (no closing %})`);
    }
    const raw = template.slice(open, close + 2);
    const [name, ...args] = template
      .slice(open + 2, close)
      .trim()
      .split(/\s+/);
    out += renderTag(name, args, raw, where, state);
    pos = close + 2;
    if (name === "plugin_root" && state.target.tokens.pluginRootFor) {
      const rest = ROOT_PATH.exec(template.slice(pos));
      if (rest) {
        out += `/${state.target.mapPath(rest[1])}`;
        pos += rest[0].length;
      }
    }
  }
}

function renderTag(
  name: string,
  args: string[],
  raw: string,
  where: string,
  state: RenderState,
): string {
  const { tokens } = state.target;
  switch (name) {
    case "plugin_root":
    case "config_dir":
    case "context_file":
    case "product":
    case "args": {
      if (args.length > 0) {
        throw new PluginGenError(
          `${where}: ${name} takes no arguments in ${raw}`,
        );
      }
      if (name === "config_dir") return tokens.configDir;
      if (name === "plugin_root") {
        if (!tokens.pluginRootFor) return tokens.pluginRoot;
        if (state.outPath === undefined) {
          throw new PluginGenError(
            `${where}: plugin_root of target "${state.target.name}" depends on the output path, but none was given`,
          );
        }
        return tokens.pluginRootFor(state.outPath);
      }
      const value =
        name === "context_file"
          ? tokens.contextFile
          : name === "product"
            ? tokens.product
            : tokens.args;
      if (value === undefined) {
        throw new PluginGenError(
          `${where}: target "${state.target.name}" defines no value for ${raw}`,
        );
      }
      return value;
    }
    case "cmd": {
      const match = args.length === 1 ? COMMAND_REF.exec(args[0]) : null;
      if (!match) {
        throw new PluginGenError(
          `${where}: cmd expects one <plugin>:<name> argument in ${raw}`,
        );
      }
      return tokens.command(match[1], match[2]);
    }
    case "include": {
      if (args.length !== 1 || !FRAGMENT_NAME.test(args[0])) {
        throw new PluginGenError(
          `${where}: include expects one fragment name (letters, digits, _ and -) in ${raw}`,
        );
      }
      return renderInclude(args[0], where, state);
    }
    default:
      throw new PluginGenError(
        `${where}: unknown tag ${raw}; allowed tags: ${TAGS.join(", ")}`,
      );
  }
}

function renderInclude(
  name: string,
  where: string,
  state: RenderState,
): string {
  const label = join(
    state.fragmentsRoot,
    state.target.fragmentDir,
    `${name}.md`,
  );
  if (state.stack.includes(label)) {
    throw new PluginGenError(
      `${where}: include cycle: ${[...state.stack, label].join(" -> ")}`,
    );
  }
  const path = resolve(state.cwd, label);
  if (!existsSync(path)) {
    throw new PluginGenError(`${where}: include fragment ${label} not found`);
  }
  return renderWith(readFileSync(path, "utf8"), label, {
    ...state,
    stack: [...state.stack, label],
  });
}

const FRONTMATTER_KEY = /^([A-Za-z0-9_][\w-]*):[ \t]*(.*)$/;

/**
 * Runs the target's frontmatter hook over `content`. Returns `content`
 * unchanged when the target has no hook or the file has no frontmatter block
 * (`---` on the first line and a closing `---`). Throws PluginGenError
 * naming `<file>:<line>` when the hook rejects an entry.
 */
export function applyFrontmatter(
  content: string,
  target: PluginTarget,
  file: string,
  outPath = "",
): string {
  const hook = target.frontmatterFor?.({ file, outPath }) ?? target.frontmatter;
  if (!hook) return content;
  const lines = content.split("\n");
  if (lines[0] !== "---") return content;
  const end = lines.indexOf("---", 1);
  if (end === -1) return content;

  const entries: FrontmatterEntry[] = [];
  const lead: string[] = [];
  for (let i = 1; i < end; i++) {
    const match = FRONTMATTER_KEY.exec(lines[i]);
    if (match) {
      entries.push({
        key: match[1],
        value: match[2].trim(),
        line: i + 1,
        lines: [lines[i]],
      });
    } else if (entries.length > 0)
      entries[entries.length - 1].lines.push(lines[i]);
    else lead.push(lines[i]);
  }

  const kept: string[] = [...lead];
  for (const entry of entries) {
    let result: FrontmatterEntry | null;
    try {
      result = hook(entry);
    } catch (err) {
      if (!(err instanceof FrontmatterError)) throw err;
      throw new PluginGenError(`${file}:${entry.line}: ${err.message}`);
    }
    if (result === null) continue;
    if (result.value !== entry.value)
      kept.push(`${entry.key}: ${result.value}`);
    else kept.push(...result.lines);
  }
  return ["---", ...kept, ...lines.slice(end)].join("\n");
}
