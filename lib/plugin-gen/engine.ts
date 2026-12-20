/**
 * lib/plugin-gen/engine.ts
 *
 * Provider-neutral template engine for plugin markdown, plus the target
 * registry. A neutral source file uses a closed set of four tags:
 *
 *   {% plugin_root %}            the target's plugin root
 *   {% cmd <plugin>:<name> %}    the target's form for invoking a command
 *   {% config_dir %}             the target's config directory
 *   {% include <name> %}         fragments/<target>/<name>.md, rendered too
 *
 * Any other `{%` is an error that names the file and line. There is no
 * frontmatter hook: frontmatter is plain text and passes through like any
 * other line. Everything target-specific lives in a registered PluginTarget.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Values a target substitutes for the value tags. */
export interface PluginTargetTokens {
  /** Rendered for `{% plugin_root %}`. */
  pluginRoot: string;
  /** Rendered for `{% config_dir %}`. */
  configDir: string;
  /** Rendered for `{% cmd <plugin>:<name> %}`. */
  command: (plugin: string, name: string) => string;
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
const TAGS = ["plugin_root", "cmd", "config_dir", "include"];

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
  });
}

interface RenderState {
  target: PluginTarget;
  fragmentsRoot: string;
  cwd: string;
  stack: string[];
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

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
      if (args.length > 0) {
        throw new PluginGenError(
          `${where}: ${name} takes no arguments in ${raw}`,
        );
      }
      return name === "plugin_root" ? tokens.pluginRoot : tokens.configDir;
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
