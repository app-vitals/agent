/**
 * lib/plugin-gen/generate.ts
 *
 * `generate` renders every markdown file (`.md` or `.md.template`) of every manifest mapping into its
 * output directory and removes orphan markdown there. `check` computes the
 * same plan without writing and reports every generated file that differs,
 * every missing output and every orphan .md in a mapped output directory.
 *
 * Paths in results and messages are `/`-separated and relative to `root`.
 * Include fragments resolve against the manifest's directory
 * (`<manifest dir>/fragments/<target>/<name>.md`).
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, posix, resolve } from "node:path";
import {
  applyFrontmatter,
  getTarget,
  PluginGenError,
  renderTemplate,
} from "./engine.ts";
import { checkForbidden, type ForbiddenProblem } from "./forbidden.ts";
import { DEFAULT_MANIFEST_PATH, parseManifest } from "./manifest.ts";

/** Command named in check messages when the caller does not pass one. */
export const DEFAULT_GENERATE_COMMAND: string = "bun run plugin-gen generate";

export interface GenerateOptions {
  /** Repo root that manifest, `src` and `out` paths are relative to. Defaults to `process.cwd()`. */
  root?: string;
  /** Manifest path relative to `root`. Defaults to `plugin-src/plugin-gen.json`. */
  manifest?: string;
}

export interface GenerateResult {
  /** Output files written. */
  written: string[];
  /** Orphan markdown files removed from mapped output directories. */
  removed: string[];
  /** Lint warnings, `<source>: message`; generation still succeeded. */
  warnings?: string[];
}

export interface CheckOptions extends GenerateOptions {
  /** Regenerate command named in failure messages. Defaults to `bun run plugin-gen generate`. */
  command?: string;
}

export type CheckProblemKind = "differs" | "missing" | "orphan";

export interface CheckProblem {
  kind: CheckProblemKind;
  /** The output file at fault. */
  path: string;
  /** The source to edit: the source file, or the mapping's `src` dir for an orphan. */
  source: string;
  message: string;
}

export interface CheckResult {
  ok: boolean;
  problems: CheckProblem[];
  /** Forbidden-string and stale-baseline problems; present only when there are any. */
  forbidden?: ForbiddenProblem[];
  /** Lint warnings, `<source>: message`; they do not affect `ok`. */
  warnings?: string[];
}

interface PlannedFile {
  target: string;
  path: string;
  source: string;
  content: string;
}

interface PlannedOrphan {
  path: string;
  source: string;
}

interface Plan {
  files: PlannedFile[];
  orphans: PlannedOrphan[];
  warnings: string[];
}

function toPosix(p: string): string {
  return p.split("\\").join("/");
}

function isDir(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

/**
 * Every `.md` file under `dir` (plus `.md.template` files when
 * `includeTemplates`), as sorted `/`-separated paths relative to it.
 */
function listMarkdown(dir: string, includeTemplates = false): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(resolve(dir, rel), {
      withFileTypes: true,
    })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (
        entry.isFile() &&
        (entry.name.endsWith(".md") ||
          (includeTemplates && entry.name.endsWith(".md.template")))
      )
        out.push(child);
    }
  };
  walk("");
  return out.sort();
}

function isContained(p: string): boolean {
  const n = posix.normalize(p);
  return !posix.isAbsolute(n) && n !== ".." && !n.startsWith("../");
}

function buildPlan(options: GenerateOptions): Plan {
  const root = options.root ?? process.cwd();
  const manifestRel = toPosix(options.manifest ?? DEFAULT_MANIFEST_PATH);
  const manifestPath = resolve(root, manifestRel);
  if (!existsSync(manifestPath)) {
    throw new PluginGenError(`${manifestRel}: manifest not found`);
  }
  const manifest = parseManifest(
    readFileSync(manifestPath, "utf8"),
    manifestRel,
  );
  const fragmentsRoot = posix.dirname(manifestRel);

  const files: PlannedFile[] = [];
  const warnings: string[] = [];
  const bySource = new Map<string, string>();
  const outDirs = new Map<string, string>();
  manifest.mappings.forEach((mapping, i) => {
    const src = posix.normalize(toPosix(mapping.src));
    const out = posix.normalize(toPosix(mapping.out));
    if (!isDir(resolve(root, src))) {
      throw new PluginGenError(
        `${manifestRel}: mappings[${i}].src: source directory ${src} not found`,
      );
    }
    const target = getTarget(mapping.target);
    if (!outDirs.has(out)) outDirs.set(out, src);
    for (const rel of listMarkdown(resolve(root, src), true)) {
      const source = posix.join(src, rel);
      const mapped = toPosix(target.mapPath(rel));
      if (!isContained(mapped)) {
        throw new PluginGenError(
          `target "${target.name}": mapPath("${rel}") returned "${mapped}", which leaves ${out}`,
        );
      }
      const path = posix.join(out, mapped);
      const prior = bySource.get(path);
      if (prior !== undefined) {
        throw new PluginGenError(
          `${path} would be generated from both ${prior} and ${source}`,
        );
      }
      bySource.set(path, source);
      const content = applyFrontmatter(
        renderTemplate(readFileSync(resolve(root, source), "utf8"), {
          target,
          file: source,
          fragmentsRoot,
          cwd: root,
          outPath: mapped,
        }),
        target,
        source,
        mapped,
      );
      for (const issue of target.lint?.({
        content,
        outPath: mapped,
        file: source,
      }) ?? []) {
        const at = issue.line === undefined ? "" : `:${issue.line}`;
        if (issue.level === "error") {
          throw new PluginGenError(`${source}${at}: ${issue.message}`);
        }
        warnings.push(`${source}${at}: ${issue.message}`);
      }
      files.push({ target: target.name, path, source, content });
    }
  });

  const orphans: PlannedOrphan[] = [];
  for (const [out, src] of outDirs) {
    if (!isDir(resolve(root, out))) continue;
    for (const rel of listMarkdown(resolve(root, out))) {
      const path = posix.join(out, rel);
      if (!bySource.has(path)) orphans.push({ path, source: src });
    }
  }
  return { files, orphans, warnings };
}

/** Forbidden-string problems for every planned file, grouped by target. */
function forbiddenProblems(root: string, plan: Plan): ForbiddenProblem[] {
  const names = [...new Set(plan.files.map((f) => f.target))];
  return names.flatMap((name) => {
    const config = getTarget(name).forbidden;
    if (!config) return [];
    const files = plan.files.filter((f) => f.target === name);
    return checkForbidden(root, files, config);
  });
}

/** Renders every mapping and removes orphan markdown from its output directory. */
export function generate(options: GenerateOptions = {}): GenerateResult {
  const root = options.root ?? process.cwd();
  const plan = buildPlan(options);
  const forbidden = forbiddenProblems(root, plan);
  if (forbidden.length > 0) {
    throw new PluginGenError(
      `nothing written; forbidden-string check failed:\n${forbidden.map((p) => p.message).join("\n")}`,
    );
  }
  for (const file of plan.files) {
    const full = resolve(root, file.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, file.content);
  }
  for (const orphan of plan.orphans) rmSync(resolve(root, orphan.path));
  return {
    written: plan.files.map((f) => f.path),
    removed: plan.orphans.map((o) => o.path),
    warnings: plan.warnings,
  };
}

/** Reports outputs that differ from, are missing from, or are not in the generated set. Never writes. */
export function check(options: CheckOptions = {}): CheckResult {
  const root = options.root ?? process.cwd();
  const command = options.command ?? DEFAULT_GENERATE_COMMAND;
  const plan = buildPlan(options);
  const problems: CheckProblem[] = [];
  for (const file of plan.files) {
    const full = resolve(root, file.path);
    if (!existsSync(full)) {
      problems.push({
        kind: "missing",
        path: file.path,
        source: file.source,
        message: `${file.path} is missing; it is generated from ${file.source}. Run \`${command}\`.`,
      });
    } else if (readFileSync(full, "utf8") !== file.content) {
      problems.push({
        kind: "differs",
        path: file.path,
        source: file.source,
        message: `${file.path} differs from its generated output; edit ${file.source} (not the generated file), then run \`${command}\`.`,
      });
    }
  }
  for (const orphan of plan.orphans) {
    problems.push({
      kind: "orphan",
      path: orphan.path,
      source: orphan.source,
      message: `${orphan.path} has no source in ${orphan.source}; add its source under ${orphan.source}, or run \`${command}\` to remove it.`,
    });
  }
  const forbidden = forbiddenProblems(root, plan);
  return {
    ok: problems.length === 0 && forbidden.length === 0,
    problems,
    warnings: plan.warnings,
    ...(forbidden.length > 0 ? { forbidden } : {}),
  };
}
