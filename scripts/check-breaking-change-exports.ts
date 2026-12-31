/**
 * scripts/check-breaking-change-exports.ts
 *
 * Classifier for the exported TypeScript surface of the lib, runtime and
 * admin workspace packages, used by the breaking-change gate
 * (scripts/check-breaking-change.ts).
 *
 * The packages ship raw .ts through per-file subpath `exports` (no types, main
 * or build). To compare the surface, this emits declarations with a
 * declaration-only tsc run for BOTH the merge base and the PR head, generates
 * a package.json per package whose `exports` point at the emitted .d.ts files,
 * then runs a pinned `@clerk/break-check` (API Extractor underneath):
 * `snapshot` on the base, `detect --baseline <base> --fail-on-breaking
 * --fail-on-skipped --no-ai` on the head. The result is deterministic: the AI
 * reviewer is disabled and no Anthropic key ever reaches the child process.
 *
 * Fail closed: a declaration-emit error, a break-check error or spawn failure,
 * and any skipped subpath all classify as "failed".
 *
 * Every effect (checkout, tsc, break-check) is injected so the classifier is
 * unit-testable; `realExportsDeps()` wires the real tools.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  copyFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import {
  type ChildOutcome,
  type Diagnostics,
  childTimeoutMs,
  describeSpawn,
} from "./check-breaking-change-diag.ts";

export type Classification = "clean" | "breaking" | "failed";

/** Pinned EXACTLY: 0.6.0 pins API Extractor 7.58.7. Bump deliberately. */
export const BREAK_CHECK_PACKAGE: string = "@clerk/break-check@0.6.0";

/** Workspace packages whose exported TS surface is classified. */
/** A workspace package and its directory beneath the repo root. */
interface ExportPackage {
  name: string;
  dir: string;
}

const EXPORT_PACKAGES: readonly ExportPackage[] = [
  { name: "@app-vitals/agent-lib", dir: "lib" },
  { name: "@app-vitals/agent-runtime", dir: "runtime" },
  { name: "@app-vitals/agent-admin", dir: "admin" },
];

/** Source directories (beneath the repo root) whose .ts files feed the classifier. */
const EXPORT_SOURCE_DIRS: readonly string[] = ["lib", "runtime", "admin/src"];

/** package.json files that carry the `exports` map; a change there can add or remove subpaths. */
const EXPORT_MANIFESTS = EXPORT_PACKAGES.map((p) => `${p.dir}/package.json`);

const TEST_FILE =
  /\.(unit|integration|smoke|canary|e2e)?\.?test\.ts$|\.fixtures\.ts$|\.d\.ts$/;

/** A changed file that can alter the exported TS surface. */
export function isExportedSurfaceInput(file: string): boolean {
  if (EXPORT_MANIFESTS.includes(file)) return true;
  if (GENERATED_FILES.includes(file)) return false;
  if (!file.endsWith(".ts") || TEST_FILE.test(file)) return false;
  if (file.split("/").includes("test-support")) return false;
  return EXPORT_SOURCE_DIRS.some((d) => file.startsWith(`${d}/`));
}

const IGNORABLE_DIR_SEGMENTS = ["test-support", "fixtures", "__tests__"];

/**
 * Test-only files under a source dir (tests, fixtures, test-support,
 * declaration files): ignored, not a contract change. Workspace templates are
 * not ignored: the gate classifies them itself. An explicit list: every
 * other file there (JSON tokens, assets, runtime/Dockerfile) stays a contract
 * change and, having no classifier, needs the pairing.
 */
export function isIgnorableUnderExportDirs(file: string): boolean {
  if (!EXPORT_SOURCE_DIRS.some((d) => file.startsWith(`${d}/`))) return false;
  if (TEST_FILE.test(file) || GENERATED_FILES.includes(file)) return true;
  const dirs = file.split("/").slice(0, -1);
  return dirs.some((seg) => IGNORABLE_DIR_SEGMENTS.includes(seg));
}

/**
 * Subpath exports that cannot be snapshotted (no TypeScript surface):
 * JSON, OpenAPI specs, Prisma files and asset trees. They are excluded from
 * the generated package.json rather than skipped by break-check; removing or
 * retargeting one is classified as breaking by classifyExportedTs, and a
 * change to the exported file itself is classified by its own contract path
 * (OpenAPI classifier, Prisma rule) or, with no classifier, needs pairing.
 */
export const NON_TS_EXCLUSION_REASON: string =
  "non-TypeScript export (JSON, OpenAPI, Prisma or asset): no declaration surface; removing or retargeting it is breaking, and its file changes are classified by their own contract path or need pairing";

/**
 * Subpaths whose target is TypeScript generated from an OpenAPI spec, per
 * package dir. Their surface is a function of the spec, which the oasdiff
 * classifier already judges; snapshotting them here flags every additive
 * regeneration as a changed `components.schemas` type. Excluded like a non-TS
 * export, so removing or retargeting one stays breaking.
 */
export const GENERATED_SUBPATHS: Record<string, readonly string[]> = {
  lib: ["./admin-types"],
};

export const GENERATED_EXCLUSION_REASON: string =
  "generated from an OpenAPI spec (admin/openapi.platform.json): its changes are classified by the OpenAPI classifier; removing or retargeting the export is breaking";

/** Generated source files that never feed the exported-surface check. */
const GENERATED_FILES = ["lib/admin-types.ts"];

type SubpathPlan = {
  /** subpath -> raw .ts target relative to the package dir. */
  entries: Record<string, string>;
  /** subpath -> reason it was excluded. */
  excluded: Record<string, string>;
};

/**
 * Plans the snapshot-able subpaths of one package from its `exports` map.
 * A `./*` pattern whose target is `<dir>/*.ts` is expanded against the files
 * in `listDir(<dir>)` (test, fixture and declaration files never count);
 * explicit entries win over the pattern.
 */
export function planSubpaths(
  exportsMap: Record<string, unknown>,
  listDir: (relDir: string) => string[],
  generated: readonly string[] = [],
): SubpathPlan {
  const entries: Record<string, string> = {};
  const excluded: Record<string, string> = {};
  for (const [key, target] of Object.entries(exportsMap)) {
    if (generated.includes(key)) {
      excluded[key] = GENERATED_EXCLUSION_REASON;
      continue;
    }
    if (key.includes("*")) {
      if (
        typeof target === "string" &&
        key.endsWith("/*") &&
        target.endsWith("/*.ts")
      ) {
        const relDir = target.slice(0, -"*.ts".length);
        for (const f of listDir(relDir).sort()) {
          if (!f.endsWith(".ts") || TEST_FILE.test(f)) continue;
          // nosemgrep: javascript.lang.security.audit.incomplete-sanitization.incomplete-sanitization -- not sanitization: Node only treats an exports key with exactly one "*" as a pattern
          const sub = key.replace("*", f.slice(0, -".ts".length));
          if (sub in exportsMap || generated.includes(sub)) continue;
          entries[sub] = `${relDir}${f}`;
        }
      } else {
        excluded[key] = NON_TS_EXCLUSION_REASON;
      }
      continue;
    }
    if (typeof target === "string" && target.endsWith(".ts")) {
      entries[key] = target;
    } else {
      excluded[key] = NON_TS_EXCLUSION_REASON;
    }
  }
  return { entries, excluded };
}

type PackageManifest = {
  name: string;
  version?: string;
  exports: Record<string, unknown>;
};

/** `./a/b.ts` -> `./a/b.d.ts` */
export function declarationTarget(tsTarget: string): string {
  return `${tsTarget.slice(0, -".ts".length)}.d.ts`;
}

/** package.json for the emitted declarations: every export points at a .d.ts. */
function generatedManifest(
  name: string,
  version: string,
  plan: SubpathPlan,
): string {
  const exportsMap: Record<string, { types: string }> = {};
  for (const [sub, target] of Object.entries(plan.entries)) {
    exportsMap[sub] = { types: declarationTarget(target) };
  }
  return JSON.stringify(
    { name, version, type: "module", exports: exportsMap },
    null,
    2,
  );
}

/**
 * break-check `acknowledgedChanges` entries, one per package: a change to an
 * exported `*Schema` constant is downgraded. Every such constant in these
 * packages is a Zod schema whose inferred type text changes whenever a field is
 * added, which API Extractor reports as breaking. Removing or renaming one is
 * caught instead by the name guard (`removedSchemaExports`).
 *
 * Accepted gap: a field removal or kind change on a schema that is not wired
 * into the OpenAPI spec is not flagged by this classifier (the OpenAPI
 * classifier only sees schemas that reach the spec).
 */
export const SCHEMA_ACKNOWLEDGED_CHANGES = EXPORT_PACKAGES.map(
  (p) => `${p.name}#*Schema`,
);

const SCHEMA_EXPORT = /\bexport\s+declare\s+const\s+([A-Za-z0-9_$]*Schema)\b/g;

/** `<declaration file>#<name>` of every exported `*Schema` constant in the emitted declarations. */
export function schemaExportNames(decls: Map<string, string>): Set<string> {
  const out = new Set<string>();
  for (const [file, content] of decls) {
    for (const m of content.matchAll(SCHEMA_EXPORT)) {
      out.add(`${file}#${m[1]}`);
    }
  }
  return out;
}

/** Schema exports present at the base but absent at head (removed, renamed or moved). */
export function removedSchemaExports(
  base: ReadonlySet<string>,
  head: ReadonlySet<string>,
): string[] {
  return [...base].filter((n) => !head.has(n)).sort();
}

/** Deterministic break-check config; version bumps are enforced elsewhere (never here). */
export function breakCheckConfig(packageDirs: string[]): string {
  return JSON.stringify(
    {
      packages: packageDirs,
      snapshotDir: ".api-snapshots",
      checkVersionBump: false,
      outputFormat: "json",
      ai: { enabled: false },
      acknowledgedChanges: SCHEMA_ACKNOWLEDGED_CHANGES,
    },
    null,
    2,
  );
}

const CHILD_ENV_ALLOW =
  /^(PATH|HOME|USER|SHELL|TMPDIR|TEMP|TMP|LANG|LC_[A-Z]+|TERM|CI|TZ|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|XDG_[A-Z_]+|(?:npm_config|NPM_CONFIG)_[A-Za-z_]+)$/;
const CHILD_ENV_DENY = /ANTHROPIC|BREAK_CHECK|TOKEN|SECRET|KEY|PASSWORD|AUTH/i;

/**
 * Env for the break-check child: an allowlist (PATH, HOME, temp dirs, locale,
 * proxy and npm settings), never any Anthropic or break-check variable and
 * never the gate's own secrets. Deterministic: the AI reviewer cannot run.
 */
export function scrubbedBreakCheckEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (!CHILD_ENV_ALLOW.test(k) || CHILD_ENV_DENY.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/** File name of break-check's JSON report. */
export const REPORT_FILE: string = "report.json";

type ToolOutcome = ChildOutcome;

interface LinkIntoCheckoutOptions {
  /** The checkout has its own installed node_modules: do not link the shared ones. */
  ownDependencies?: boolean;
}

export type ExportsDeps = {
  /** Writes the tree of `rev` into `dest` (e.g. `git archive`); throws on failure. */
  checkout: (rev: string, dest: string) => void;
  /** Declaration-only tsc run for the given tsconfig. */
  emit: (tsconfigPath: string) => ToolOutcome;
  /** Runs the pinned break-check CLI with `args` in `cwd` with the given (scrubbed) env. */
  breakCheck: (
    args: string[],
    cwd: string,
    env: Record<string, string>,
  ) => ToolOutcome;
  /** Parent env to scrub for the break-check child. */
  env: Record<string, string | undefined>;
  /** Existing directories to symlink into each checkout so third-party imports resolve (node_modules). */
  linkIntoCheckout?: (
    dest: string,
    side: "base" | "head",
    opts?: LinkIntoCheckoutOptions,
  ) => void;
  /** True when the lockfile differs between merge base and head; throws when it cannot tell. Without it (or `installBaseDeps`) both sides share the working tree's node_modules. */
  lockfileChanged?: (mb: string, head: string) => boolean;
  /** Installs the base checkout's own dependencies (`bun install --frozen-lockfile`) into `srcRoot`; only called when `lockfileChanged` is true. */
  installBaseDeps?: (srcRoot: string) => ToolOutcome;
  /** Existing directories to symlink into each declaration root so ambient types (bun-types) resolve. */
  linkIntoDecl?: (declRoot: string) => void;
  /** Lists `file#name` of exported `*Schema` constants in emitted declarations; defaults to `schemaExportNames`. */
  listSchemaNames?: (decls: Map<string, string>) => Set<string>;
  /** Snapshot every subpath instead of only the affected ones (slow). */
  checkAll?: boolean;
  /** Where to put scratch files; defaults to the OS temp dir. */
  tmpRoot?: string;
  /** Copy break-check's report.json here after detect (the CI artifact dir). */
  reportDir?: string;
  /** Debugging: leave the scratch dir in place. */
  keepScratch?: boolean;
  /** Collects per-phase timing and the cause of a failed verdict. */
  diag?: Diagnostics;
};

function readManifest(srcRoot: string, dir: string): PackageManifest {
  return JSON.parse(readFileSync(join(srcRoot, dir, "package.json"), "utf8"));
}

function listDirIn(srcRoot: string, pkgDir: string) {
  return (rel: string): string[] => {
    const p = join(srcRoot, pkgDir, rel);
    return existsSync(p) ? readdirSync(p) : [];
  };
}

interface EmitTsconfigOptions {
  srcRoot: string;
  outDir: string;
  files: string[];
  paths: Record<string, string[]>;
}

/** tsconfig for the declaration-only emit of one side. */
function emitTsconfig(opts: EmitTsconfigOptions): string {
  return JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        declaration: true,
        emitDeclarationOnly: true,
        outDir: opts.outDir,
        rootDir: opts.srcRoot,
        types: ["bun-types"],
        typeRoots: [join(opts.srcRoot, "node_modules")],
        paths: opts.paths,
      },
      files: opts.files,
    },
    null,
    2,
  );
}

interface WorkspacePathsPlan {
  name: string;
  dir: string;
  plan: SubpathPlan;
  /** The package's raw `exports` map; needed to resolve generated subpaths. */
  exportsMap?: Record<string, unknown>;
  /** Generated subpaths: left out of the compared surface but still resolvable. */
  generated?: readonly string[];
}

/**
 * Maps each workspace import specifier to the raw source of THIS side, so a side never sees the other's types.
 * Generated subpaths are not part of the compared surface (`plan.entries`) but are
 * mapped too: otherwise they resolve through node_modules to the head's copy.
 */
export function workspacePaths(
  srcRoot: string,
  plans: WorkspacePathsPlan[],
): Record<string, string[]> {
  const paths: Record<string, string[]> = {};
  const add = (name: string, dir: string, sub: string, target: string) => {
    const spec = sub === "." ? name : `${name}/${sub.slice(2)}`;
    paths[spec] = [join(srcRoot, dir, target)];
  };
  for (const { name, dir, plan, exportsMap, generated } of plans) {
    for (const [sub, target] of Object.entries(plan.entries)) {
      add(name, dir, sub, target);
    }
    for (const sub of generated ?? []) {
      const target = exportsMap?.[sub];
      if (typeof target === "string" && target.endsWith(".ts")) {
        add(name, dir, sub, target);
      }
    }
  }
  return paths;
}

type Side = {
  declRoot: string;
  plans: {
    name: string;
    dir: string;
    version: string;
    plan: SubpathPlan;
    /** The package's raw `exports` map. */
    exportsMap: Record<string, unknown>;
  }[];
};

/** Checks out `rev` and emits declarations for every exported subpath. */
function emitSide(
  label: "base" | "head",
  rev: string,
  scratch: string,
  deps: ExportsDeps,
  ownDependencies = false,
): Side {
  const srcRoot = join(scratch, `${label}-src`);
  const declRoot = join(scratch, `${label}-decl`);
  mkdirSync(srcRoot, { recursive: true });
  mkdirSync(declRoot, { recursive: true });
  const diag = deps.diag;
  const timed = <T>(phase: string, fn: () => T): T =>
    diag ? diag.time(phase, fn) : fn();
  timed("checkout", () => deps.checkout(rev, srcRoot));
  if (ownDependencies && deps.installBaseDeps) {
    // The lockfile changed: base source must resolve against base's own dependencies.
    const installed = timed("install base", () =>
      (deps.installBaseDeps as NonNullable<ExportsDeps["installBaseDeps"]>)(
        srcRoot,
      ),
    );
    if (installed.error || installed.status !== 0) {
      diag?.fail("install base", installed, "base dependency install failed");
      throw new Error("base dependency install failed");
    }
  }
  // Prisma generate is timed on its own inside makeLinkIntoCheckout.
  deps.linkIntoCheckout?.(srcRoot, label, { ownDependencies });

  const plans = EXPORT_PACKAGES.map((p) => {
    const m = readManifest(srcRoot, p.dir);
    return {
      ...p,
      version: m.version ?? "0.0.0",
      exportsMap: m.exports ?? {},
      plan: planSubpaths(
        m.exports ?? {},
        listDirIn(srcRoot, p.dir),
        GENERATED_SUBPATHS[p.dir],
      ),
    };
  });
  const files = plans.flatMap((p) =>
    Object.values(p.plan.entries).map((t) => join(srcRoot, p.dir, t)),
  );
  const tsconfigPath = join(scratch, `${label}-tsconfig.json`);
  writeFileSync(
    tsconfigPath,
    emitTsconfig({
      srcRoot,
      outDir: declRoot,
      files,
      paths: workspacePaths(
        srcRoot,
        plans.map((p) => ({ ...p, generated: GENERATED_SUBPATHS[p.dir] })),
      ),
    }),
  );
  const emitPhase = `emit ${label}`;
  const emitted = timed(emitPhase, () => deps.emit(tsconfigPath));
  if (emitted.error || emitted.status !== 0) {
    diag?.fail(emitPhase, emitted, "declaration emit failed");
    throw new Error("declaration emit failed");
  }
  for (const p of plans) {
    for (const t of Object.values(p.plan.entries)) {
      if (!existsSync(join(declRoot, p.dir, declarationTarget(t)))) {
        throw new Error("declaration missing for an exported subpath");
      }
    }
  }
  return { declRoot, plans };
}

/** The comparable shape of one side: entries per package and the emitted declarations. */
export type SideSurface = {
  /** package dir -> subpath -> raw .ts target relative to the package dir. */
  entries: Record<string, Record<string, string>>;
  /** Emitted .d.ts files: path relative to the declaration root (posix) -> content. */
  decls: Map<string, string>;
};

const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']|<reference\s+path=["']([^"']+)["']/g;

function resolveSpecifier(
  spec: string,
  fromFile: string,
  side: SideSurface,
): string | null {
  if (spec.startsWith(".")) {
    const base = posix.normalize(posix.join(posix.dirname(fromFile), spec));
    const stem = base.replace(/\.(d\.ts|[cm]?[jt]s)$/, "");
    for (const c of [`${stem}.d.ts`, `${base}/index.d.ts`]) {
      if (side.decls.has(c)) return c;
    }
    return null;
  }
  for (const p of EXPORT_PACKAGES) {
    let sub: string | undefined;
    if (spec === p.name) sub = ".";
    else if (spec.startsWith(`${p.name}/`)) {
      sub = `./${spec.slice(p.name.length + 1)}`;
    }
    if (sub === undefined) continue;
    const target = side.entries[p.dir]?.[sub];
    return target ? posix.join(p.dir, declarationTarget(target)) : null;
  }
  return null; // third-party: identical node_modules on both sides
}

/** Every declaration file a subpath's surface can depend on (itself included). */
export function declarationClosure(
  entryFile: string,
  side: SideSurface,
): Set<string> {
  const seen = new Set<string>();
  const stack = [entryFile];
  while (stack.length > 0) {
    const f = stack.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    const content = side.decls.get(f);
    if (content === undefined) continue;
    for (const m of content.matchAll(SPECIFIER)) {
      const target = resolveSpecifier((m[1] ?? m[2]) as string, f, side);
      if (target && !seen.has(target)) stack.push(target);
    }
  }
  return seen;
}

interface SelectAffectedSubpathsOptions {
  all?: boolean;
}

/**
 * Subpaths whose surface could differ between base and head: the export is
 * new, removed or retargeted, or a declaration file in its (conservative)
 * import closure differs. Everything else has a byte-identical declaration
 * graph, so snapshotting it cannot produce a finding; skipping it keeps the
 * gate fast (API Extractor costs seconds per subpath on the admin package).
 * Returns `package dir -> subpaths`.
 */
export function selectAffectedSubpaths(
  base: SideSurface,
  head: SideSurface,
  opts: SelectAffectedSubpathsOptions = {},
): Record<string, string[]> {
  const changed = new Set<string>();
  for (const f of new Set([...base.decls.keys(), ...head.decls.keys()])) {
    if (base.decls.get(f) !== head.decls.get(f)) changed.add(f);
  }
  const out: Record<string, string[]> = {};
  for (const p of EXPORT_PACKAGES) {
    const b = base.entries[p.dir] ?? {};
    const h = head.entries[p.dir] ?? {};
    const picked: string[] = [];
    for (const sub of [
      ...new Set([...Object.keys(b), ...Object.keys(h)]),
    ].sort()) {
      let affected = opts.all === true || b[sub] !== h[sub];
      if (!affected) {
        const file = posix.join(p.dir, declarationTarget(h[sub] as string));
        for (const side of [base, head]) {
          for (const f of declarationClosure(file, side)) {
            if (changed.has(f)) affected = true;
          }
        }
      }
      if (affected) picked.push(sub);
    }
    out[p.dir] = picked;
  }
  return out;
}

function readDecls(declRoot: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string) => {
    for (const e of readdirSync(join(declRoot, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name !== "node_modules") walk(r);
      } else if (e.name.endsWith(".d.ts")) {
        out.set(r, readFileSync(join(declRoot, r), "utf8"));
      }
    }
  };
  walk("");
  return out;
}

const GLOBAL_TYPE_REF = /\b(?:Bun|NodeJS)\./;

/**
 * Declarations that mention the Bun or NodeJS globals need the bun-types
 * ambient declarations to extract; add the reference (resolved through the
 * linked node_modules) only where used, since loading them costs seconds.
 */
function addGlobalTypeReferences(declRoot: string, decls: Map<string, string>) {
  for (const [f, content] of decls) {
    if (!GLOBAL_TYPE_REF.test(content)) continue;
    writeFileSync(
      join(declRoot, f),
      `/// <reference types="bun-types" />\n${content}`,
    );
  }
}

/**
 * True when head removes or retargets a subpath that base exports: a TS
 * subpath missing from head's snapshot-able entries (deleted, or now a
 * non-TS target), or an excluded non-TS subpath that is gone or points
 * elsewhere. Decided from the manifests, so break-check never has to compare
 * a subpath that exists on one side only.
 */
function removesOrRetargetsExport(
  base: Side["plans"],
  head: Side["plans"],
): boolean {
  for (const b of base) {
    const h = head.find((p) => p.dir === b.dir);
    if (!h) return true;
    for (const sub of Object.keys(b.plan.entries)) {
      if (!(sub in h.plan.entries)) return true;
    }
    for (const sub of Object.keys(b.plan.excluded)) {
      if (!(sub in h.exportsMap)) return true;
      if (
        JSON.stringify(h.exportsMap[sub]) !== JSON.stringify(b.exportsMap[sub])
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Writes manifests (selected subpaths only) and the break-check config for one side. */
function writeSide(
  side: Side,
  selected: Record<string, string[]>,
  deps: ExportsDeps,
  decls: Map<string, string>,
): string {
  deps.linkIntoDecl?.(side.declRoot);
  addGlobalTypeReferences(side.declRoot, decls);
  const dirs: string[] = [];
  for (const p of side.plans) {
    const picked = selected[p.dir] ?? [];
    if (picked.length === 0) continue;
    const entries: Record<string, string> = {};
    for (const sub of picked) {
      const t = p.plan.entries[sub];
      if (t) entries[sub] = t;
    }
    writeFileSync(
      join(side.declRoot, p.dir, "package.json"),
      generatedManifest(p.name, p.version, { entries, excluded: {} }),
    );
    dirs.push(p.dir);
  }
  const configPath = join(side.declRoot, "break-check.config.json");
  writeFileSync(configPath, breakCheckConfig(dirs));
  return configPath;
}

/**
 * Classifies the exported TS surface change between `mb` (merge base) and
 * `head`. `clean` covers additions and non-breaking changes.
 */
export function classifyExportedTs(
  mb: string,
  head: string,
  deps: ExportsDeps,
): Classification {
  let scratch: string | undefined;
  try {
    scratch = mkdtempSync(join(deps.tmpRoot ?? tmpdir(), "break-check-"));
    const lockChanged =
      deps.installBaseDeps !== undefined && deps.lockfileChanged !== undefined
        ? (deps.lockfileChanged as NonNullable<ExportsDeps["lockfileChanged"]>)
        : undefined;
    const baseOwnDeps = lockChanged
      ? deps.diag
        ? deps.diag.time("lockfile check", () => lockChanged(mb, head))
        : lockChanged(mb, head)
      : false;
    const base = emitSide("base", mb, scratch, deps, baseOwnDeps);
    const cur = emitSide("head", head, scratch, deps);
    const surface = (s: Side): SideSurface => ({
      entries: Object.fromEntries(s.plans.map((p) => [p.dir, p.plan.entries])),
      decls: readDecls(s.declRoot),
    });
    const baseSurface = surface(base);
    const headSurface = surface(cur);
    if (removesOrRetargetsExport(base.plans, cur.plans)) return "breaking";
    const listNames = deps.listSchemaNames ?? schemaExportNames;
    if (
      removedSchemaExports(
        listNames(baseSurface.decls),
        listNames(headSurface.decls),
      ).length > 0
    ) {
      return "breaking";
    }
    const affected = selectAffectedSubpaths(baseSurface, headSurface, {
      all: deps.checkAll,
    });
    // A subpath new at head is an addition (clean); removals were handled
    // above. Compare only subpaths present on both sides, so neither side's
    // generated manifest can be empty (break-check errors on `exports: {}`).
    const selected: Record<string, string[]> = {};
    for (const [dir, subs] of Object.entries(affected)) {
      const b = baseSurface.entries[dir] ?? {};
      const h = headSurface.entries[dir] ?? {};
      selected[dir] = subs.filter((s) => s in b && s in h);
    }
    if (Object.values(selected).every((s) => s.length === 0)) return "clean";
    const baseConfig = writeSide(base, selected, deps, baseSurface.decls);
    const headConfig = writeSide(cur, selected, deps, headSurface.decls);
    const env = scrubbedBreakCheckEnv(deps.env);
    const baselineDir = join(scratch, "baseline");
    const run = <T>(phase: string, fn: () => T): T =>
      deps.diag ? deps.diag.time(phase, fn) : fn();
    const snap = run("snapshot", () =>
      deps.breakCheck(
        [
          "snapshot",
          "--config",
          baseConfig,
          "--output",
          baselineDir,
          "--fail-on-skipped",
        ],
        base.declRoot,
        env,
      ),
    );
    if (snap.error || snap.status !== 0) {
      deps.diag?.fail("snapshot", snap, "break-check snapshot failed");
      return "failed";
    }
    const reportPath = join(scratch, REPORT_FILE);
    const detect = run("detect", () =>
      deps.breakCheck(
        [
          "detect",
          "--config",
          headConfig,
          "--baseline",
          baselineDir,
          "--format",
          "json",
          "--output",
          reportPath,
          "--fail-on-breaking",
          "--fail-on-skipped",
          "--no-ai",
        ],
        cur.declRoot,
        env,
      ),
    );
    if (deps.reportDir && existsSync(reportPath)) {
      try {
        copyFileSync(reportPath, join(deps.reportDir, REPORT_FILE));
      } catch {
        // best effort: the copy is for the CI artifact only
      }
    }
    if (detect.error) {
      deps.diag?.fail("detect", detect, "break-check detect failed");
      return "failed";
    }
    if (detect.status === 0) return "clean";
    if (detect.status !== 1) {
      deps.diag?.fail("detect", detect, "break-check detect failed");
      return "failed";
    }
    // Exit 1 is both "breaking" and "skipped subpath": the report tells them apart.
    if (reportSaysBreaking(reportPath)) return "breaking";
    deps.diag?.fail(
      "detect",
      detect,
      "break-check exited 1 without a breaking report (skipped subpath or internal error)",
    );
    return "failed";
  } catch (err) {
    deps.diag?.failWith(err);
    return "failed";
  } finally {
    if (scratch && !deps.keepScratch) {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

/**
 * True when the JSON report records breaking changes. break-check checks
 * `--fail-on-breaking` before `--fail-on-skipped`, so exit 1 with this flag
 * set is a breaking verdict (pairing applies even if a skip co-occurred);
 * exit 1 without it is a skipped subpath or an internal error: failed.
 */
export function reportSaysBreaking(reportPath: string): boolean {
  try {
    const r = JSON.parse(readFileSync(reportPath, "utf8")) as {
      hasBreakingChanges?: unknown;
    };
    return r.hasBreakingChanges === true;
  } catch {
    return false;
  }
}

/** Prisma schemas whose generated clients the exported TS surface imports: [package dir, schema path]. */
const PRISMA_CLIENTS: readonly (readonly [string, string])[] = [
  ["admin", "prisma/schema"],
  ["chat", "prisma/schema.prisma"],
];

/** Generates the Prisma client of `pkgDir` inside `checkout` from that checkout's own schema; throws on failure. */
type PrismaGenerate = (
  checkout: string,
  pkgDir: string,
  schema: string,
) => void;

/**
 * Links dependencies into a checkout. Both sides share the working tree's
 * node_modules, except a base installed with its own (lockfile changed). Generated Prisma clients are gitignored: the head side links
 * the working tree's, while the base side generates its own from its own
 * schemas, because base source does not type-check against a head client
 * after a schema change (TS2322). A generate failure throws, so the gate
 * fails closed rather than falling back to the head client.
 */
export function makeLinkIntoCheckout(
  repoRoot: string,
  generate: PrismaGenerate,
  diag?: Diagnostics,
): (
  dest: string,
  side: "base" | "head",
  opts?: LinkIntoCheckoutOptions,
) => void {
  const link = (dest: string, rel: string) => {
    const target = join(repoRoot, rel);
    if (!existsSync(target)) return;
    const path = join(dest, rel);
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) symlinkSync(target, path);
  };
  return (dest, side, opts) => {
    // A base with its own installed dependencies links none of the shared ones.
    if (!opts?.ownDependencies) {
      for (const rel of [
        "node_modules",
        ...EXPORT_PACKAGES.map((p) => `${p.dir}/node_modules`),
        "chat/node_modules",
      ]) {
        link(dest, rel);
      }
    }
    for (const [dir, schema] of PRISMA_CLIENTS) {
      if (side === "head") link(dest, `${dir}/prisma/client`);
      // A base without the schema has no client to generate (nothing imports it).
      else if (existsSync(join(dest, dir, schema))) {
        if (diag)
          diag.time("prisma generate", () => generate(dest, dir, schema));
        else generate(dest, dir, schema);
      }
    }
  };
}

/** Real tools: `git archive`, the repo's tsc, and a pinned `npx @clerk/break-check`. Every child has a timeout and bounded captured output. */
export async function realExportsDeps(
  repoRoot: string,
  env: Record<string, string | undefined>,
  diag?: Diagnostics,
): Promise<ExportsDeps> {
  const { spawnSync } = await import("node:child_process");
  const timeout = childTimeoutMs(env);
  const MAX_BUFFER = 64 * 1024 * 1024;
  const generatePrismaClient: PrismaGenerate = (checkout, pkgDir, schema) => {
    // Prefer the checkout's own prisma (a base with its own install); a shared link resolves to the working tree's.
    const own = join(checkout, "node_modules/.bin/prisma");
    const r = spawnSync(
      existsSync(own) ? own : join(repoRoot, "node_modules/.bin/prisma"),
      ["generate", `--schema=${schema}`],
      {
        cwd: join(checkout, pkgDir),
        encoding: "utf8",
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: MAX_BUFFER,
        env: { ...env } as NodeJS.ProcessEnv,
      },
    );
    if (r.status !== 0 || r.error) {
      const o = describeSpawn(r);
      diag?.fail("prisma generate", o, "prisma generate failed");
      throw new Error("prisma generate failed");
    }
  };
  return {
    env,
    diag,
    checkout: (rev, dest) => {
      const archive = spawnSync("git", ["archive", "--format=tar", rev], {
        cwd: repoRoot,
        maxBuffer: 1024 * 1024 * 1024,
        timeout,
        killSignal: "SIGKILL",
      });
      if (archive.status !== 0 || archive.error) {
        diag?.fail("checkout", describeSpawn(archive), "git archive failed");
        throw new Error("git archive failed");
      }
      const tar = spawnSync("tar", ["-x", "-C", dest], {
        input: archive.stdout,
        timeout,
        killSignal: "SIGKILL",
      });
      if (tar.status !== 0 || tar.error) {
        diag?.fail("checkout", describeSpawn(tar), "tar failed");
        throw new Error("tar failed");
      }
    },
    lockfileChanged: (mb, head) => {
      const show = (rev: string) => {
        const r = spawnSync("git", ["show", `${rev}:bun.lock`], {
          cwd: repoRoot,
          encoding: "utf8",
          timeout,
          killSignal: "SIGKILL",
          maxBuffer: MAX_BUFFER,
        });
        if (r.error) throw new Error("git show bun.lock failed");
        // Exit 128 is a lockfile absent at that revision; anything else is an error.
        if (r.status === 128) return null;
        if (r.status !== 0) throw new Error("git show bun.lock failed");
        return r.stdout;
      };
      return show(mb) !== show(head);
    },
    installBaseDeps: (srcRoot) => {
      if (!existsSync(join(srcRoot, "bun.lock"))) {
        return {
          status: null,
          error: true,
          errorMessage: "base revision has no bun.lock",
        };
      }
      return describeSpawn(
        spawnSync("bun", ["install", "--frozen-lockfile"], {
          cwd: srcRoot,
          encoding: "utf8",
          timeout,
          killSignal: "SIGKILL",
          maxBuffer: MAX_BUFFER,
          env: { ...env } as NodeJS.ProcessEnv,
        }),
      );
    },
    linkIntoCheckout: makeLinkIntoCheckout(
      repoRoot,
      generatePrismaClient,
      diag,
    ),
    linkIntoDecl: (dest) => {
      const target = join(repoRoot, "node_modules");
      const link = join(dest, "node_modules");
      if (existsSync(target) && !existsSync(link)) symlinkSync(target, link);
    },
    emit: (tsconfigPath) =>
      describeSpawn(
        spawnSync(
          join(repoRoot, "node_modules/.bin/tsc"),
          ["-p", tsconfigPath],
          {
            encoding: "utf8",
            timeout,
            killSignal: "SIGKILL",
            maxBuffer: MAX_BUFFER,
          },
        ),
      ),
    breakCheck: (args, cwd, childEnv) =>
      describeSpawn(
        spawnSync("npx", ["--yes", BREAK_CHECK_PACKAGE, ...args], {
          cwd,
          env: childEnv,
          encoding: "utf8",
          timeout,
          killSignal: "SIGKILL",
          maxBuffer: MAX_BUFFER,
        }),
      ),
  };
}
