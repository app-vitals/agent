#!/usr/bin/env bun
/**
 * scripts/consumer-smoke.ts
 *
 * Consumer smoke test: proves the published artifacts are usable WITHOUT the
 * monorepo. In an empty scratch directory it
 *
 *   1. `bun add`s @app-vitals/agent-lib, -runtime and -admin at VERSION (from
 *      the npm registry, or from local tarballs, see below),
 *      and fails if the installed tree holds more than one @app-vitals/agent-lib
 *      copy (e.g. nested under agent-admin) or any copy not at VERSION,
 *   2. derives the entry list from this repo's lib/runtime/admin package.json
 *      `exports` (non-wildcard entries as-is; wildcard patterns expanded by
 *      globbing the source dir) and imports every module entry from the
 *      installed packages. Non-module assets (json, prisma schema/migrations,
 *      package.json, prisma.config) are checked with require.resolve instead.
 *      An exports-map entry or lib module missing from the published package
 *      therefore fails the run,
 *   3. boots the published images (ghcr.io/app-vitals/agent and
 *      ghcr.io/app-vitals/agent-admin at VERSION): startAgent([]) /
 *      startAdmin([]) are what their entrypoints run. With no platform config
 *      the assertion is "starts without a module-resolution error and reaches
 *      its first log marker" (agent: agent home initialized; admin: starting
 *      admin service, then failing fast on the missing database).
 *
 * The base-image contract smoke (runtime/base-image-contract.smoke.test.ts)
 * is run by the workflow, not here.
 *
 * Usage:
 *   bun scripts/consumer-smoke.ts --version 1.2.3 [--dir SCRATCH]
 *   bun scripts/consumer-smoke.ts --version 1.2.3 --pack          # no release needed
 *   bun scripts/consumer-smoke.ts --version 1.2.3 --tarballs DIR  # prebuilt tgz
 * --no-import-probe skips step 2 (admin's entries need a generated Prisma
 * client, absent in the docker CI job). --no-admin-boot boots only the agent image (the admin image is built in a
 * separate CI job). --no-agent-boot / --no-chat-boot skip those image boots. Env: CONSUMER_SMOKE_VERSION, CONSUMER_SMOKE_DIR. Boot checks need docker and
 * are on by default for registry installs, off for --pack/--tarballs
 * (override with --boot / --no-boot).
 */

import { randomBytes } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Exports = Record<string, string>;
type Entry = { specifier: string; mode: "import" | "resolve" };

interface SmokePackage {
  dir: string;
  name: string;
}

const PACKAGES: readonly SmokePackage[] = [
  { dir: "lib", name: "@app-vitals/agent-lib" },
  { dir: "runtime", name: "@app-vitals/agent-runtime" },
  { dir: "admin", name: "@app-vitals/agent-admin" },
];

const MODULE_FILE = /\.(ts|tsx|js|mjs|cjs)$/;
/** Test files and test-support fixtures (these need dev-only deps like ajv). */
const TEST_FILE =
  /(\.(unit|integration|smoke|canary|e2e)?\.?test\.(ts|tsx|js)|\.fixtures\.ts)$/;
/** Subpaths that are code but need dev-only deps: existence check only. */
const RESOLVE_ONLY = new Set(["./prisma.config"]);

function entryMode(subpath: string, target: string): "import" | "resolve" {
  if (RESOLVE_ONLY.has(subpath)) return "resolve";
  return MODULE_FILE.test(target) ? "import" : "resolve";
}

function specifierFor(name: string, subpath: string): string {
  return subpath === "." ? name : `${name}${subpath.slice(1)}`;
}

/** Files (relative to pkgDir) a wildcard export target expands to, tests excluded. */
function expandWildcard(target: string, pkgDir: string): string[] {
  const [tgtPre, tgtPost] = target.split("*") as [string, string];
  const glob = new Bun.Glob(`${tgtPre.replace(/^\.\//, "")}**/*${tgtPost}`);
  return [...glob.scanSync({ cwd: pkgDir })]
    .filter((f) => !f.split("/").includes("node_modules"))
    .filter((f) => !TEST_FILE.test(f))
    .sort();
}

/** Expand a package.json `exports` map into probe entries. */
export function deriveEntries(
  name: string,
  exports: Exports,
  pkgDir: string,
): Entry[] {
  const out: Entry[] = [];
  for (const [subpath, target] of Object.entries(exports)) {
    if (!subpath.includes("*")) {
      out.push({
        specifier: specifierFor(name, subpath),
        mode: entryMode(subpath, target),
      });
      continue;
    }
    const [subPre, subPost] = subpath.split("*") as [string, string];
    const [tgtPre, tgtPost] = target.split("*") as [string, string];
    for (const file of expandWildcard(target, pkgDir)) {
      const star = file.slice(
        tgtPre.replace(/^\.\//, "").length,
        file.length - tgtPost.length,
      );
      const sub = `${subPre}${star}${subPost}`;
      out.push({
        specifier: specifierFor(name, sub),
        // nosemgrep: javascript.lang.security.audit.incomplete-sanitization.incomplete-sanitization -- not sanitization: the result only feeds entryMode's end-anchored file-extension test
        mode: entryMode(sub, target.replace("*", star)),
      });
    }
  }
  return out;
}

/**
 * Export targets that only exist after a build step (`prisma generate`), so the
 * checkout never has them (gitignored). Wildcards over these are verified
 * against the INSTALLED package, which is what actually ships them.
 */
const GENERATED_TARGET_PREFIXES = ["./prisma/client/"];

function isGeneratedTarget(target: string): boolean {
  return GENERATED_TARGET_PREFIXES.some((p) => target.startsWith(p));
}

/**
 * Wildcard exports that expand to zero files: they would otherwise probe nothing and pass.
 * Source wildcards are globbed in `pkgDir` (the checkout); generated-output wildcards
 * are globbed in `installedDir` (the installed package) when given.
 */
export function findEmptyWildcards(
  exports: Exports,
  pkgDir: string,
  installedDir?: string,
): string[] {
  return Object.entries(exports)
    .filter(([subpath, target]) => {
      if (!subpath.includes("*")) return false;
      const dir =
        installedDir !== undefined && isGeneratedTarget(target)
          ? installedDir
          : pkgDir;
      return expandWildcard(target, dir).length === 0;
    })
    .map(([subpath, target]) => `${subpath} -> ${target} matches no files`);
}

/**
 * Modules under `srcDir` (relative to pkgDir) that no exports entry reaches and
 * that are not allowlisted as private. Catches shipped-but-unexported modules.
 */
export function findUnreachableModules(
  exports: Exports,
  files: string[],
  privateModules: ReadonlySet<string> = new Set(),
): string[] {
  const targets = Object.values(exports).map((t) => t.replace(/^\.\//, ""));
  const reaches = (file: string) =>
    targets.some((t) => {
      if (!t.includes("*")) return t === file;
      const [pre, post] = t.split("*") as [string, string];
      return (
        file.length >= pre.length + post.length &&
        file.startsWith(pre) &&
        file.endsWith(post)
      );
    });
  return files
    .filter((f) => MODULE_FILE.test(f) && !TEST_FILE.test(f))
    .filter((f) => !privateModules.has(f) && !reaches(f))
    .sort()
    .map(
      (f) =>
        `${f} is shipped but not reachable through exports (export it or allowlist it as private)`,
    );
}

/** Script run inside the scratch dir: import/resolve every entry, report all failures. */
export function buildProbeScript(entries: Entry[]): string {
  return `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const entries = ${JSON.stringify(entries)};
const failures = [];
for (const { specifier, mode } of entries) {
  try {
    if (mode === "import") await import(specifier);
    else require.resolve(specifier);
  } catch (err) {
    failures.push(specifier + " (" + mode + "): " + (err && err.message ? err.message : err));
  }
}
console.log("[consumer-smoke] checked " + entries.length + " entries, " + failures.length + " failed");
for (const f of failures) console.error("  FAIL " + f);
if (failures.length > 0) process.exit(1);
`;
}

export const RESOLUTION_ERROR =
  /Cannot find (module|package)|Module not found|ResolveMessage|Could not resolve|ERR_MODULE_NOT_FOUND/i;

const BOOT_MARKERS = {
  agent: "[agent] agent home initialized",
  admin: "[admin] starting admin service",
} as const;

interface EvaluateBootOptions {
  logs: string;
  exitCode: number | null;
}

export function evaluateBoot(
  kind: keyof typeof BOOT_MARKERS,
  r: EvaluateBootOptions,
): { ok: boolean; reason: string } {
  if (RESOLUTION_ERROR.test(r.logs))
    return { ok: false, reason: "module resolution error in container logs" };
  if (!r.logs.includes(BOOT_MARKERS[kind])) {
    return {
      ok: false,
      reason: `never logged "${BOOT_MARKERS[kind]}" (exit ${r.exitCode})`,
    };
  }
  return { ok: true, reason: "started past module loading" };
}

/** Throwaway Postgres for the chat boot check; not a published artifact. */
const CHAT_SMOKE_POSTGRES_IMAGE: string = "postgres:17-alpine";
const CHAT_SMOKE_DB_PASSWORD = "smoke";
const CHAT_MIGRATIONS_MARKER = "[chat] migrations complete";

/** `docker run` args for the chat image, pointed at the throwaway Postgres by name. */
export function buildChatDockerRunArgs(
  image: string,
  name: string,
  network: string,
  pgHost: string,
): string[] {
  return [
    "docker",
    "run",
    "-d",
    "--name",
    name,
    "--network",
    network,
    "-e",
    `DATABASE_URL_SHIPWRIGHT_CHAT=postgres://postgres:${CHAT_SMOKE_DB_PASSWORD}@${pgHost}:5432/chat`,
    image,
  ];
}

interface EvaluateChatBootOptions {
  logs: string;
  healthBody: string | null;
}

/** Verdict for a chat boot: no resolution error, migrations applied, healthy. */
export function evaluateChatBoot(r: EvaluateChatBootOptions): {
  ok: boolean;
  reason: string;
} {
  if (RESOLUTION_ERROR.test(r.logs))
    return { ok: false, reason: "module resolution error in container logs" };
  if (!r.logs.includes(CHAT_MIGRATIONS_MARKER))
    return { ok: false, reason: `never logged "${CHAT_MIGRATIONS_MARKER}"` };
  if (r.healthBody === null)
    return { ok: false, reason: "GET /health never answered" };
  try {
    if ((JSON.parse(r.healthBody) as { status?: string }).status === "ok")
      return { ok: true, reason: "migrated and healthy" };
  } catch {
    // fall through to the failure below
  }
  return { ok: false, reason: `unexpected /health body: ${r.healthBody}` };
}

type Args = {
  version: string;
  dir?: string;
  tarballs?: string;
  pack: boolean;
  boot: boolean;
  agentImage: string;
  adminImage: string;
  chatImage: string;
  bootAgent: boolean;
  bootAdmin: boolean;
  bootChat: boolean;
  importProbe: boolean;
};

export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined>,
): Args {
  const flag = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const version = (flag("version") ?? env.CONSUMER_SMOKE_VERSION ?? "").replace(
    /^v/,
    "",
  );
  if (!version)
    throw new Error(
      "version required: --version X.Y.Z or CONSUMER_SMOKE_VERSION",
    );
  const tarballs = flag("tarballs");
  const pack = argv.includes("--pack");
  const local = pack || tarballs !== undefined;
  const boot = argv.includes("--boot")
    ? true
    : argv.includes("--no-boot")
      ? false
      : !local;
  return {
    version,
    dir: flag("dir") ?? env.CONSUMER_SMOKE_DIR,
    tarballs,
    pack,
    boot,
    agentImage: flag("agent-image") ?? `ghcr.io/app-vitals/agent:${version}`,
    importProbe: !argv.includes("--no-import-probe"),
    bootAgent: !argv.includes("--no-agent-boot"),
    bootAdmin: !argv.includes("--no-admin-boot"),
    bootChat: !argv.includes("--no-chat-boot"),
    adminImage:
      flag("admin-image") ?? `ghcr.io/app-vitals/agent-admin:${version}`,
    chatImage: flag("chat-image") ?? `ghcr.io/app-vitals/agent-chat:${version}`,
  };
}

// ─── Side-effecting steps ───────────────────────────────────────────────────

function run(cmd: string[], cwd: string, quiet = false) {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const stdout = p.stdout.toString();
  const stderr = p.stderr.toString();
  if (!quiet && p.exitCode !== 0) process.stderr.write(`${stdout}${stderr}`);
  return { exitCode: p.exitCode, stdout, stderr };
}

/** Pack lib/runtime/admin from COPIES with the version stamped; the repo is untouched. */
function packLocal(repoRoot: string, version: string, outDir: string): void {
  const work = mkdtempSync(join(tmpdir(), "consumer-smoke-pack-"));
  for (const { dir, name } of PACKAGES) {
    const dest = join(work, dir);
    cpSync(join(repoRoot, dir), dest, {
      recursive: true,
      filter: (src) => !src.split("/").includes("node_modules"),
    });
    const pkgPath = join(dest, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    pkg.version = version;
    for (const field of ["dependencies", "devDependencies"]) {
      for (const dep of Object.keys(pkg[field] ?? {})) {
        if (pkg[field][dep].startsWith("workspace:")) pkg[field][dep] = version;
      }
    }
    // Drop lifecycle scripts: the copy has no node_modules to run them with.
    delete pkg.scripts;
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    const r = run(["bun", "pm", "pack", "--destination", outDir], dest);
    if (r.exitCode !== 0) throw new Error(`bun pm pack failed for ${name}`);
  }
}

function tarballFor(dir: string, pkgName: string): string {
  const prefix = pkgName.replace("@", "").replace("/", "-");
  const f = readdirSync(dir).find(
    (n) => n.startsWith(`${prefix}-`) && n.endsWith(".tgz"),
  );
  if (!f) throw new Error(`no tarball for ${pkgName} in ${dir}`);
  return resolve(dir, f);
}

async function install(args: Args, scratch: string): Promise<void> {
  const pkg: Record<string, unknown> = {
    name: "consumer-smoke-scratch",
    private: true,
    type: "module",
  };
  let specs: string[];
  if (args.tarballs) {
    const tgz = Object.fromEntries(
      PACKAGES.map((p) => [
        p.name,
        tarballFor(args.tarballs as string, p.name),
      ]),
    );
    // Inter-package deps (admin -> lib, runtime -> lib + admin) are pinned to
    // VERSION, which is not on the registry: point each at its local tarball.
    pkg.overrides = Object.fromEntries(
      Object.entries(tgz).map(([n, t]) => [n, `file:${t}`]),
    );
    specs = Object.values(tgz).map((t) => `file:${t}`);
  } else {
    specs = PACKAGES.map((p) => `${p.name}@${args.version}`);
  }
  writeFileSync(join(scratch, "package.json"), JSON.stringify(pkg, null, 2));
  if (args.tarballs) {
    // Local tarballs need no registry propagation, but bun add can still fail
    // transiently: a small retry budget, with each failure's stderr logged.
    await retryBunAdd(
      () => run(["bun", "add", "--no-cache", ...specs], scratch, true),
      {
        sleep: Bun.sleep,
        log: (m) => console.error(m),
        attempts: PACK_BUN_ADD_ATTEMPTS,
        delayMs: PACK_BUN_ADD_RETRY_DELAY_MS,
      },
    );
    return;
  }
  // npm publish can lag the release: wait for every package to be visible, then
  // retry bun add (its own resolution can lag the registry API a little longer).
  await waitForPackages(
    PACKAGES.map((p) => p.name),
    args.version,
    {
      isVisible: npmViewVisible,
      sleep: Bun.sleep,
      log: (m) => console.error(m),
    },
  );
  await retryBunAdd(
    () => run(["bun", "add", "--no-cache", ...specs], scratch, true),
    { sleep: Bun.sleep, log: (m) => console.error(m) },
  );
}

/** Total time to wait for npm propagation, and for bun add to succeed after it. */
const REGISTRY_WAIT_MS: number = 10 * 60_000;
const REGISTRY_POLL_INTERVAL_MS: number = 15_000;
const BUN_ADD_ATTEMPTS: number = 30;
const BUN_ADD_RETRY_DELAY_MS: number = 20_000;
export const PACK_BUN_ADD_ATTEMPTS: number = 3;
export const PACK_BUN_ADD_RETRY_DELAY_MS: number = 5_000;

type Sleep = (ms: number) => Promise<unknown>;

/** True when `npm view name@version` finds the published version. */
function npmViewVisible(name: string, version: string): boolean {
  const r = run(
    ["npm", "view", `${name}@${version}`, "version"],
    process.cwd(),
    true,
  );
  return r.exitCode === 0 && r.stdout.trim() === version;
}

interface WaitForPackagesOptions {
  isVisible: (name: string, version: string) => boolean | Promise<boolean>;
  sleep: Sleep;
  log?: (msg: string) => void;
  timeoutMs?: number;
  intervalMs?: number;
}

/**
 * Poll until every package is visible at `version`, up to `timeoutMs` total
 * (counted in sleep time). Throws naming each package@version still missing.
 */
export async function waitForPackages(
  names: readonly string[],
  version: string,
  opts: WaitForPackagesOptions,
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? REGISTRY_WAIT_MS;
  const intervalMs = opts.intervalMs ?? REGISTRY_POLL_INTERVAL_MS;
  let waited = 0;
  for (;;) {
    const missing: string[] = [];
    for (const name of names)
      if (!(await opts.isVisible(name, version)))
        missing.push(`${name}@${version}`);
    if (missing.length === 0) return;
    if (waited >= timeoutMs)
      throw new Error(
        `registry never showed ${missing.join(", ")} after ${Math.round(waited / 1000)}s`,
      );
    opts.log?.(
      `[consumer-smoke] waiting for registry: ${missing.join(", ")} not yet visible`,
    );
    await opts.sleep(intervalMs);
    waited += intervalMs;
  }
}

interface RetryBunAddOptions {
  sleep: Sleep;
  log?: (msg: string) => void;
  attempts?: number;
  delayMs?: number;
}

/** Run `bun add` until it succeeds or the attempt budget is spent. */
export async function retryBunAdd(
  attempt: () => { exitCode: number | null; stderr: string },
  opts: RetryBunAddOptions,
): Promise<void> {
  const attempts = opts.attempts ?? BUN_ADD_ATTEMPTS;
  for (let i = 1; i <= attempts; i++) {
    const r = attempt();
    if (r.exitCode === 0) return;
    opts.log?.(
      `[consumer-smoke] bun add attempt ${i}/${attempts} failed: ${r.stderr.trim().split("\n").pop()}`,
    );
    if (i === attempts) throw new Error("bun add failed");
    await opts.sleep(opts.delayMs ?? BUN_ADD_RETRY_DELAY_MS);
  }
}

/** Paths of every installed @app-vitals/agent-lib under `scratch`, nested copies included. */
function findAgentLibCopies(
  scratch: string,
): { path: string; version: string }[] {
  const glob = new Bun.Glob(
    "**/node_modules/@app-vitals/agent-lib/package.json",
  );
  return [...glob.scanSync({ cwd: scratch })].sort().map((f) => ({
    path: f,
    version: JSON.parse(readFileSync(join(scratch, f), "utf8")).version,
  }));
}

/** Failures for an installed tree that is not exactly one agent-lib copy at VERSION. */
export function checkAgentLibCopies(
  copies: { path: string; version: string }[],
  version: string,
): string[] {
  const out = copies
    .filter((c) => c.version !== version)
    .map((c) => `${c.path} is ${c.version}, expected ${version}`);
  if (copies.length !== 1)
    out.push(
      `expected exactly 1 @app-vitals/agent-lib copy, found ${copies.length}: ${copies.map((c) => c.path).join(", ")}`,
    );
  return out;
}

function importProbe(repoRoot: string, scratch: string): boolean {
  let failed = false;
  const failures: string[] = [];
  const entries: Entry[] = [];
  for (const { dir, name } of PACKAGES) {
    const pkgDir = join(repoRoot, dir);
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    const exports = pkg.exports as Exports;
    entries.push(...deriveEntries(name, exports, pkgDir));
    for (const f of findEmptyWildcards(
      exports,
      pkgDir,
      join(scratch, "node_modules", name),
    ))
      failures.push(`${name}: ${f}`);
  }
  for (const f of failures) console.error(`  FAIL exports: ${f}`);
  if (failures.length > 0) failed = true;
  writeFileSync(join(scratch, "probe.mjs"), buildProbeScript(entries));
  const r = run(["bun", "probe.mjs"], scratch, true);
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  if (r.exitCode !== 0) failed = true;
  return !failed;
}

/** Script run inside the scratch dir: listTypes() must not throw without agent-types/. */
const LIST_TYPES_PROBE: string = `import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
// specialty-types is internal (no exports entry), so load it from the installed package dir.
const pkgDir = dirname(createRequire(import.meta.url).resolve("@app-vitals/agent-admin/package.json"));
const { SpecialtyTypes } = await import(pathToFileURL(join(pkgDir, "src", "specialty-types.ts")).href);
const warn = console.warn;
console.warn = () => {};
const types = new SpecialtyTypes().listTypes();
console.warn = warn;
if (!Array.isArray(types) || types.length < 1) {
  console.error("  FAIL listTypes() returned no options: " + JSON.stringify(types));
  process.exit(1);
}
console.log("[consumer-smoke] listTypes() ok: " + types.map((t) => t.name).join(", "));
`;

/** listTypes() from the installed tarball (no agent-types/ shipped) must not throw. */
function listTypesProbe(scratch: string): boolean {
  writeFileSync(join(scratch, "list-types-probe.mjs"), LIST_TYPES_PROBE);
  const r = run(["bun", "list-types-probe.mjs"], scratch, true);
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  return r.exitCode === 0;
}

/**
 * `docker run` args for a boot check. The agent image ENTRYPOINT is
 * runtime/entrypoint-main.ts, which exits 1 on missing SHIPWRIGHT_AGENT_ID /
 * SHIPWRIGHT_API_URL / SHIPWRIGHT_AGENT_API_KEY before spawning index.ts, so
 * the agent check bypasses it and runs startAgent([]) directly. The runtime
 * image ships no workspace templates, so startAgent throws "Missing workspace
 * template" unless a specialty is supplied: the fixture specialty is mounted
 * from the checkout (what the unit/integration suites use). The admin
 * ENTRYPOINT (`bun run admin/src/main.ts`) is startAdmin([]) already. No
 * platform config is provided in either case.
 */
const FIXTURE_SPECIALTIES = resolve(
  import.meta.dir,
  "..",
  "runtime",
  "fixtures",
  "specialties",
);

export function buildDockerRunArgs(
  kind: keyof typeof BOOT_MARKERS,
  image: string,
  name: string,
  fixtureSpecialties: string | null,
): string[] {
  return [
    "docker",
    "run",
    "-d",
    "--name",
    name,
    "-e",
    "AGENT_HOME=/tmp/agent-home",
    // The admin image refuses to boot in production without an encryption key.
    // A per-run throwaway key keeps the smoke honest (no plaintext-env bypass).
    ...(kind === "admin"
      ? ["-e", `SHIPWRIGHT_ENCRYPTION_KEY=${randomBytes(32).toString("hex")}`]
      : []),
    ...(kind === "agent" && fixtureSpecialties !== null
      ? [
          "-v",
          `${fixtureSpecialties}:/fixture-specialties:ro`,
          "-e",
          "SHIPWRIGHT_SPECIALTIES_DIR=/fixture-specialties",
          "-e",
          "SHIPWRIGHT_DEFAULT_AGENT_TYPE=fixture",
        ]
      : []),
    ...(kind === "agent"
      ? ["--entrypoint", "bun", image, "run", "index.ts"]
      : [image]),
  ];
}

/**
 * The "shipped" agent scenario: SHIPWRIGHT_SPECIALTIES_DIR,
 * SHIPWRIGHT_DEFAULT_AGENT_TYPE and SHIPWRIGHT_REPO_ROOT are all unset, so the
 * image must seed the workspace from its own /app/agent-types/specialist.
 */
const SHIPPED_HEALTH_MARKER = "[agent] health server on port";
const SHIPPED_SEED_CHECK = [
  "cmp",
  "/tmp/agent-home/workspace/CLAUDE.md",
  "/app/agent-types/specialist/templates/CLAUDE.md.template",
];

async function bootImage(
  kind: keyof typeof BOOT_MARKERS,
  image: string,
  shipped = false,
): Promise<boolean> {
  const name = `consumer-smoke-${kind}${shipped ? "-shipped" : ""}-${process.pid}`;
  // A locally built image (CI's agent:ci) is not on any registry: only pull when absent.
  const local = run(["docker", "image", "inspect", image], process.cwd(), true);
  if (local.exitCode !== 0) {
    const pull = run(["docker", "pull", image], process.cwd());
    if (pull.exitCode !== 0) return false;
  }
  const start = run(
    buildDockerRunArgs(kind, image, name, shipped ? null : FIXTURE_SPECIALTIES),
    process.cwd(),
  );
  if (start.exitCode !== 0) return false;
  let logs = "";
  let exitCode: number | null = null;
  let seedFailure: string | null = null;
  try {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const l = run(["docker", "logs", name], process.cwd(), true);
      logs = l.stdout + l.stderr;
      const st = run(
        [
          "docker",
          "inspect",
          "-f",
          "{{.State.Running}} {{.State.ExitCode}}",
          name,
        ],
        process.cwd(),
        true,
      );
      const [running, code] = st.stdout.trim().split(" ");
      if (running === "false") exitCode = Number(code);
      if (
        shipped
          ? logs.includes(SHIPPED_HEALTH_MARKER)
          : logs.includes(BOOT_MARKERS[kind])
      ) {
        if (shipped) {
          const seed = run(
            ["docker", "exec", name, ...SHIPPED_SEED_CHECK],
            process.cwd(),
            true,
          );
          if (seed.exitCode !== 0)
            seedFailure =
              `workspace CLAUDE.md differs from the shipped specialist template: ${seed.stdout}${seed.stderr}`.trim();
        }
        break;
      }
      if (RESOLUTION_ERROR.test(logs) || running === "false") break;
      await Bun.sleep(2_000);
    }
  } finally {
    run(["docker", "rm", "-f", name], process.cwd(), true);
  }
  const verdict = evaluateBoot(kind, { logs, exitCode });
  if (shipped && verdict.ok) {
    if (!logs.includes(SHIPPED_HEALTH_MARKER))
      Object.assign(verdict, {
        ok: false,
        reason: `never logged "${SHIPPED_HEALTH_MARKER}" (exit ${exitCode})`,
      });
    else if (seedFailure)
      Object.assign(verdict, { ok: false, reason: seedFailure });
  }
  console.log(
    `[consumer-smoke] boot ${kind}${shipped ? " (shipped specialist, no env overrides)" : ""} ${image}: ${verdict.ok ? "ok" : "FAIL"} (${verdict.reason})`,
  );
  if (!verdict.ok) console.error(logs.split("\n").slice(-30).join("\n"));
  return verdict.ok;
}

/** Boot the chat image against a throwaway Postgres; true when migrated and healthy. */
async function bootChat(image: string): Promise<boolean> {
  const id = `consumer-smoke-chat-${process.pid}`;
  const pg = `${id}-pg`;
  const cwd = process.cwd();
  const local = run(["docker", "image", "inspect", image], cwd, true);
  if (
    local.exitCode !== 0 &&
    run(["docker", "pull", image], cwd).exitCode !== 0
  )
    return false;
  let logs = "";
  let healthBody: string | null = null;
  try {
    if (run(["docker", "network", "create", id], cwd).exitCode !== 0)
      return false;
    const db = run(
      [
        "docker",
        "run",
        "-d",
        "--name",
        pg,
        "--network",
        id,
        "-e",
        `POSTGRES_PASSWORD=${CHAT_SMOKE_DB_PASSWORD}`,
        "-e",
        "POSTGRES_DB=chat",
        CHAT_SMOKE_POSTGRES_IMAGE,
      ],
      cwd,
    );
    if (db.exitCode !== 0) return false;
    // Postgres needs a moment; the chat preflight fails fast if it is not up yet.
    for (let i = 0; i < 30; i++) {
      if (
        run(
          ["docker", "exec", pg, "pg_isready", "-U", "postgres", "-d", "chat"],
          cwd,
          true,
        ).exitCode === 0
      )
        break;
      await Bun.sleep(1_000);
    }
    if (run(buildChatDockerRunArgs(image, id, id, pg), cwd).exitCode !== 0)
      return false;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const l = run(["docker", "logs", id], cwd, true);
      logs = l.stdout + l.stderr;
      if (RESOLUTION_ERROR.test(logs)) break;
      const st = run(
        ["docker", "inspect", "-f", "{{.State.Running}}", id],
        cwd,
        true,
      );
      if (st.stdout.trim() === "false") break;
      if (logs.includes(CHAT_MIGRATIONS_MARKER)) {
        // The slim image has no curl; bun is always there.
        const h = run(
          [
            "docker",
            "exec",
            id,
            "bun",
            "-e",
            'const r = await fetch("http://127.0.0.1:3000/health"); if (!r.ok) process.exit(1); console.log(await r.text());',
          ],
          cwd,
          true,
        );
        if (h.exitCode === 0) {
          healthBody = h.stdout.trim();
          break;
        }
      }
      await Bun.sleep(2_000);
    }
  } finally {
    run(["docker", "rm", "-f", id, pg], cwd, true);
    run(["docker", "network", "rm", id], cwd, true);
  }
  const verdict = evaluateChatBoot({ logs, healthBody });
  console.log(
    `[consumer-smoke] boot chat ${image}: ${verdict.ok ? "ok" : "FAIL"} (${verdict.reason})`,
  );
  if (!verdict.ok) console.error(logs.split("\n").slice(-30).join("\n"));
  return verdict.ok;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2), process.env);
  const repoRoot = resolve(import.meta.dir, "..");
  const scratch = args.dir
    ? resolve(args.dir)
    : mkdtempSync(join(tmpdir(), "consumer-smoke-"));
  mkdirSync(scratch, { recursive: true });
  if (readdirSync(scratch).length > 0)
    throw new Error(`scratch dir ${scratch} is not empty`);
  console.log(`[consumer-smoke] version ${args.version}, scratch ${scratch}`);

  if (args.pack) {
    args.tarballs = mkdtempSync(join(tmpdir(), "consumer-smoke-tgz-"));
    packLocal(repoRoot, args.version, args.tarballs);
  }
  await install(args, scratch);
  const libFailures = checkAgentLibCopies(
    findAgentLibCopies(scratch),
    args.version,
  );
  for (const f of libFailures) console.error(`  FAIL agent-lib: ${f}`);
  let ok =
    (args.importProbe ? importProbe(repoRoot, scratch) : true) &&
    (args.importProbe ? listTypesProbe(scratch) : true) &&
    libFailures.length === 0;
  if (args.boot) {
    const results = [
      ...(args.bootAgent
        ? [
            await bootImage("agent", args.agentImage),
            await bootImage("agent", args.agentImage, true),
          ]
        : []),
      ...(args.bootAdmin ? [await bootImage("admin", args.adminImage)] : []),
      ...(args.bootChat ? [await bootChat(args.chatImage)] : []),
    ];
    ok = ok && results.every(Boolean);
  } else {
    console.log("[consumer-smoke] boot checks skipped");
  }
  if (!ok) process.exit(1);
  console.log("[consumer-smoke] OK");
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[consumer-smoke] fatal:", err);
    process.exit(1);
  });
}
