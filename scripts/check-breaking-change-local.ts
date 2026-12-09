#!/usr/bin/env bun
/**
 * scripts/check-breaking-change-local.ts
 *
 * Reproduces the breaking-change gate's classifiers locally. Checks nothing
 * out itself: git archive writes both sides into a scratch dir that is KEPT
 * and printed, so a failure can be inspected.
 *
 * Usage: bun scripts/check-breaking-change-local.ts <pr-number | base..head>
 *   Env: BREAK_CHECK_ALL=1 snapshots every subpath (slow);
 *        BREAKING_CHANGE_CHILD_TIMEOUT_MS overrides the per-child timeout.
 * Expect several minutes. The OpenAPI surface needs `oasdiff` on PATH and is
 * skipped with a message when it is missing.
 *
 * Run it from a checkout at the head revision: db:generate runs here, and the
 * head side links this checkout's Prisma clients, so a head that changes a
 * Prisma schema is otherwise type-checked against the wrong client. It warns
 * (and continues) when the checkout HEAD differs from the resolved head.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyOpenApi,
  type OasdiffOutcome,
  OPENAPI_SPECS,
} from "./check-breaking-change.ts";
import {
  childTimeoutMs,
  Diagnostics,
  describeSpawn,
} from "./check-breaking-change-diag.ts";
import {
  type Classification,
  classifyExportedTs,
  type ExportsDeps,
  realExportsDeps,
} from "./check-breaking-change-exports.ts";

export type Target =
  | { kind: "pr"; pr: number }
  | { kind: "range"; base: string; head: string };

export const USAGE: string =
  "usage: bun scripts/check-breaking-change-local.ts <pr-number | base..head>";

/** Parses the single positional argument; returns an error string when invalid. */
export function parseArgs(argv: string[]): Target | { error: string } {
  if (argv.length !== 1) return { error: USAGE };
  const arg = argv[0] as string;
  if (/^\d+$/.test(arg)) return { kind: "pr", pr: Number(arg) };
  const m = arg.includes("...")
    ? null
    : /^([^.\s][^\s]*?)\.\.([^.\s][^\s]*)$/.exec(arg);
  if (m) return { kind: "range", base: m[1] as string, head: m[2] as string };
  return { error: USAGE };
}

/** Prisma clients the head tsc emit needs (gitignored, so often stale). */
export const GENERATE_PACKAGES: readonly string[] = ["admin", "chat"];

export interface LocalDeps {
  log: (line: string) => void;
  diag: Diagnostics;
  env: Record<string, string | undefined>;
  /** Resolves a PR number to base and head revisions. */
  resolvePr: (pr: number) => { base: string; head: string };
  mergeBase: (base: string, head: string) => string;
  /** True when the working-tree HEAD is the same commit as `head`. */
  checkoutAt: (head: string) => boolean;
  /** Runs `bun run db:generate` in a package dir; returns true on success. */
  generate: (pkgDir: string) => boolean;
  hasOasdiff: () => boolean;
  classifyOpenApi: (mb: string, head: string) => Classification;
  classifyExports: (
    mb: string,
    head: string,
    scratchRoot: string,
  ) => Classification;
  makeScratchRoot: () => string;
  /** Path of the break report under the scratch root, when written. */
  readReport: (scratchRoot: string) => string | null;
}

/** Runs the wrapper; returns the process exit code (0 clean, 1 breaking or failed, 2 usage). */
export function runLocal(argv: string[], deps: LocalDeps): number {
  const { log, diag } = deps;
  const target = parseArgs(argv);
  if ("error" in target) {
    log(target.error);
    return 2;
  }
  let mb: string;
  let head: string;
  try {
    const r =
      target.kind === "pr"
        ? deps.resolvePr(target.pr)
        : { base: target.base, head: target.head };
    head = r.head;
    mb = diag.time("merge-base", () => deps.mergeBase(r.base, r.head));
  } catch (err) {
    diag.failWith(err, "resolve");
    for (const l of diag.failureLines()) log(l);
    log("verdict: failed");
    return 1;
  }

  if (!deps.checkoutAt(head)) {
    log(
      `WARNING: this checkout's HEAD is not the head revision (${head}). db:generate runs here and the head side uses these Prisma clients, so a head that changes a Prisma schema can get a wrong verdict. Check out the head first for a faithful result.`,
    );
  }

  log(
    `Generating Prisma clients (${GENERATE_PACKAGES.join(", ")}) with db:generate first; a stale gitignored client makes the head tsc emit fail.`,
  );
  for (const pkg of GENERATE_PACKAGES) {
    const ok = diag.time(`db:generate ${pkg}`, () => deps.generate(pkg));
    if (!ok) {
      diag.fail(`db:generate ${pkg}`, undefined, "db:generate failed");
      for (const l of diag.failureLines()) log(l);
      log("exports verdict: failed");
      return 1;
    }
  }

  let openapi: Classification | "skipped" = "skipped";
  if (deps.hasOasdiff()) {
    openapi = deps.classifyOpenApi(mb, head);
  } else {
    log(
      `OpenAPI surface SKIPPED: oasdiff is not installed (${OPENAPI_SPECS.join(", ")} not checked). Install oasdiff to include it.`,
    );
  }

  const scratchRoot = deps.makeScratchRoot();
  const exportsVerdict = deps.classifyExports(mb, head, scratchRoot);
  log(`exports verdict: ${exportsVerdict}`);
  if (openapi !== "skipped") log(`openapi verdict: ${openapi}`);
  for (const l of diag.failureLines()) log(l);
  for (const l of diag.timingLines()) log(l);
  const report = deps.readReport(scratchRoot);
  if (report) {
    log("break report:");
    log(report);
  } else {
    log("break report: none written");
  }
  log(`scratch dir kept: ${scratchRoot}`);
  const bad =
    exportsVerdict !== "clean" ||
    (openapi !== "skipped" && openapi !== "clean");
  return bad ? 1 : 0;
}

/**
 * Writes the base and head specs to a fresh temp dir (synchronously, so they
 * are on disk before `run` starts), calls `run` with their paths, and removes
 * the dir afterwards, also when `run` throws.
 */
export function withSpecFiles<T>(
  base: string,
  head: string,
  run: (basePath: string, headPath: string) => T,
): T {
  const dir = mkdtempSync(join(tmpdir(), "oasdiff-local-"));
  try {
    const basePath = join(dir, "base.json");
    const headPath = join(dir, "head.json");
    writeFileSync(basePath, base);
    writeFileSync(headPath, head);
    return run(basePath, headPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function realDeps(): LocalDeps {
  const env = process.env;
  const repoRoot = process.cwd();
  const timeout = childTimeoutMs(env);
  const diag = new Diagnostics({ env, timeoutMs: timeout });
  const child = {
    encoding: "utf8" as const,
    timeout,
    killSignal: "SIGKILL" as const,
    cwd: repoRoot,
  };
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, child);
    if (r.status !== 0) throw new Error(`git ${args[0]} failed`);
    return r.stdout.trim();
  };
  return {
    log: (l) => console.log(l),
    diag,
    env,
    resolvePr: (pr) => {
      const r = spawnSync(
        "gh",
        ["pr", "view", String(pr), "--json", "baseRefName,headRefOid"],
        child,
      );
      if (r.status !== 0) throw new Error("gh pr view failed");
      const j = JSON.parse(r.stdout) as {
        baseRefName: string;
        headRefOid: string;
      };
      git("fetch", "origin", j.baseRefName, `pull/${pr}/head`);
      return { base: `origin/${j.baseRefName}`, head: j.headRefOid };
    },
    mergeBase: (b, h) => git("merge-base", b, h),
    checkoutAt: (h) => {
      try {
        return git("rev-parse", "HEAD") === git("rev-parse", `${h}^{commit}`);
      } catch {
        return false;
      }
    },
    generate: (pkg) =>
      spawnSync("bun", ["run", "db:generate"], {
        ...child,
        cwd: join(repoRoot, pkg),
      }).status === 0,
    hasOasdiff: () => spawnSync("oasdiff", ["--version"], child).status === 0,
    classifyOpenApi: (mb, head) =>
      classifyOpenApi([...OPENAPI_SPECS], mb, head, {
        diag,
        mergeBase: (b) => b,
        readSpec: (rev, path) => {
          const r = spawnSync("git", ["show", `${rev}:${path}`], {
            ...child,
            maxBuffer: 256 * 1024 * 1024,
          });
          return r.status === 0 ? r.stdout : null;
        },
        oasdiff: (a, b): OasdiffOutcome =>
          withSpecFiles(a, b, (basePath, headPath) =>
            describeSpawn(
              spawnSync(
                "oasdiff",
                ["breaking", basePath, headPath, "--fail-on", "ERR"],
                { ...child, maxBuffer: 64 * 1024 * 1024 },
              ),
            ),
          ),
      }),
    classifyExports: (mb, head, scratchRoot) => {
      // realExportsDeps is async; the caller awaits via the sync bridge below.
      throw new Error(`unreachable ${mb} ${head} ${scratchRoot}`);
    },
    makeScratchRoot: () => mkdtempSync(join(tmpdir(), "bcg-local-")),
    readReport: (root) => {
      for (const d of existsSync(root) ? readdirSync(root) : []) {
        const p = join(root, d, "report.json");
        if (existsSync(p)) return readFileSync(p, "utf8");
      }
      return null;
    },
  };
}

if (import.meta.main) {
  const deps = realDeps();
  const exportsDeps = await realExportsDeps(
    process.cwd(),
    process.env,
    deps.diag,
  );
  deps.classifyExports = (mb, head, scratchRoot) =>
    classifyExportedTs(mb, head, {
      ...exportsDeps,
      tmpRoot: scratchRoot,
      keepScratch: true,
      checkAll: process.env.BREAK_CHECK_ALL === "1",
    } satisfies ExportsDeps);
  process.exit(runLocal(process.argv.slice(2), deps));
}
