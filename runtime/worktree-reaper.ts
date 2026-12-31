/**
 * agent/src/runtime/worktree-reaper.ts
 *
 * Stale-worktree age sweep (WTR-1.2) — a pure-filesystem background pass
 * that force-removes `worktrees/<repo>-<branch>` directories that have gone
 * stale (older than the configured cleanup_after_days),
 * mirroring the workspace CLAUDE.md instruction that worktrees older than 14
 * days are removed automatically.
 *
 * Unlike pr-state-reconciler.ts, this module makes NO GitHub or task-store
 * calls — it only reads the synced policy refs, lists the worktrees/ directory,
 * checks mtimes against an injected clock, and runs `git worktree remove
 * --force` for stale matches. It reuses WTR-1.1's readCleanupMergedWorktrees
 * / readCleanupAfterDays (check-helpers.ts) rather than reimplementing
 * policy reads.
 *
 * Orphan folders: a stale worktrees/<dirname> with NO `.git` entry can never
 * be handled by `git worktree remove` (git answers "is not a working tree"
 * every pass), so it is deleted directly instead — regardless of whether its
 * prefix matches a scoped repo — and the deletion is logged with its dirname.
 * Deletion is confined to plain directories directly under worktrees/: the
 * production removal uses lstat, never follows a symlink (an entry that is
 * itself a symlink is refused, and rm does not descend into symlinks inside
 * the folder), and the resolved target must sit directly under the real
 * worktrees/ path.
 *
 * Shape mirrors pr-state-reconciler.ts: an injected-deps interface, a pure
 * `reconcileStaleWorktrees(deps)` core function, per-directory try/catch
 * error isolation (console.error, not console.warn — matches
 * reconcilePrState's per-record loop) so one bad directory can't abort the
 * rest of the batch, and a `buildProductionDeps()` factory wiring real
 * fs/git calls at the bottom.
 *
 * Wired into agent/src/index.ts's PR-state-reconciler setInterval (WTR-1.4)
 * as a third, independent try/catch pass on the same tick — see the Step 5b
 * doc comment in index.ts for the full rationale.
 */

import { execFile } from "node:child_process";
import {
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, dirname as parentDir } from "node:path";
import { promisify } from "node:util";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import { readCleanupAfterDays } from "./cleanup-after-days-ref.ts";
import { readCleanupMergedWorktrees } from "./cleanup-merged-worktrees-ref.ts";
import type { Clock } from "./clock.ts";
import { SystemClock } from "./clock.ts";
import { resolveWorkspacePath, splitOrgRepo } from "./workspace-paths.ts";

const execFileAsync = promisify(execFile);

// ─── Types ────────────────────────────────────────────────────────────────────

/** A single `removeWorktree(repo, dirname)` invocation — exported for test-fixture typing. */
export interface RemoveWorktreeCall {
  repo: string;
  dirname: string;
}

export interface WorktreeReaperDeps {
  /** Reads the `cleanup_merged_worktrees` policy field. */
  readCleanupMergedWorktrees: () => Promise<boolean>;
  /** Reads the `cleanup_after_days` policy field. */
  readCleanupAfterDays: () => Promise<number>;
  /** Lists dirnames directly under worktrees/ (not full paths). */
  listWorktreeDirs: () => string[];
  /**
   * Returns the agent's currently-configured repo scope, read fresh on
   * every reconcileStaleWorktrees() call — mirrors PrStateReconcilerDeps's
   * own getScopedRepos field, so a scope change (a repo added/removed via
   * syncConfig()) is picked up on the very next reconcile pass instead of
   * being frozen at first-tick memoization time.
   */
  getScopedRepos: () => string[];
  /** mtime lookup for a given worktree dirname. */
  statMtime: (dirname: string) => Date;
  /** Force-removes a worktree: `git -C repos/{repo} worktree remove worktrees/{dirname} --force`. */
  removeWorktree: (repo: string, dirname: string) => Promise<void>;
  /**
   * True when worktrees/<dirname> has a `.git` entry (file or directory,
   * symlink included). Must not throw. A false result marks an orphan folder.
   */
  hasGitEntry: (dirname: string) => boolean;
  /**
   * Deletes an orphan worktrees/<dirname> (no `.git` entry) directly. Must
   * never follow a symlink or remove anything outside worktrees/.
   */
  removeOrphanDir: (dirname: string) => Promise<void>;
  /**
   * True when worktrees/<dirname>/.git is a real directory (a standalone
   * clone), not a file or symlink. Must not throw.
   */
  gitEntryIsDirectory: (dirname: string) => boolean;
  /** Injected time source — never call Date.now()/new Date() directly. */
  clock: Clock;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Resolve the scoped repo that owns a worktree dirname via longest-prefix
 * match.
 *
 * `worktrees/<dirname>` uses the BARE repo name convention (e.g.
 * "acme-agency-feat-foo"), but agentReposRef.get() (and therefore
 * deps.getScopedRepos()) returns "org/repo"-formatted strings in production
 * (see agent-repos-ref.ts's doc comment) — so every scoped entry is first
 * normalized to its bare repo name via splitOrgRepo() (the same helper
 * pr-state-reconciler.ts uses to derive its own worktree dirname prefix from
 * `record.repo`) before comparing against dirname. An entry with no "/" is
 * already bare and normalizes to itself, which keeps the pre-RCO-1.1 bare-
 * name-only scope format meaningful and matching unchanged.
 *
 * Repo names can themselves contain dashes (e.g. "example-repo"), so a naive
 * first-dash split of dirname is unsafe — instead every normalized bare name
 * is checked as a candidate prefix (`dirname === bareName` or
 * `dirname.startsWith(bareName + "-")`, so a match only counts at a "-"
 * boundary, never mid-word) and the LONGEST matching bare name wins (so
 * "example-repo" wins over a hypothetical shorter false-positive prefix like
 * "example").
 *
 * Ambiguity guard: two DISTINCT scoped "org/repo" entries can normalize to
 * the SAME bare name (e.g. "org-a/widget" and "org-b/widget" both ->
 * "widget") — the bare-dirname worktree convention has no way to tell them
 * apart. Rather than arbitrarily picking one org's repo and silently
 * mismatching the worktree (which could point `git worktree remove` at the
 * wrong repo's local clone), a same-bare-name collision among the
 * longest-matching entries is treated as unmatched (null), same as "no
 * match" from the caller's point of view, but logged distinctly by the
 * caller-visible sentinel below so it doesn't read as an ordinary
 * "no scoped repo matches" case in Sentry.
 */
const AMBIGUOUS_MATCH = Symbol("ambiguous-match");

function resolveOwningRepo(
  dirname: string,
  scopedRepos: string[],
): string | null | typeof AMBIGUOUS_MATCH {
  let bestBareName: string | null = null;
  let bestOriginals: Set<string> = new Set();

  for (const repo of scopedRepos) {
    const [, bareName] = splitOrgRepo(repo);
    if (!bareName) continue; // defensive — e.g. a malformed "org/" entry
    const isMatch = dirname === bareName || dirname.startsWith(`${bareName}-`);
    if (!isMatch) continue;

    if (bestBareName === null || bareName.length > bestBareName.length) {
      bestBareName = bareName;
      bestOriginals = new Set([repo]);
    } else if (bareName.length === bestBareName.length) {
      bestOriginals.add(repo);
    }
  }

  if (bestBareName === null) return null;
  // Multiple distinct scoped entries tied for the longest match and share
  // the same normalized bare name — e.g. "org-a/widget" + "org-b/widget".
  // Note a single scoped entry appearing twice (or one repo matching under
  // two different-length prefixes) never reaches here since bestOriginals
  // is reset whenever a strictly longer bareName is found.
  if (bestOriginals.size > 1) return AMBIGUOUS_MATCH;
  return bestBareName;
}

/** True when `mtime` is older than `cleanupAfterDays` days before `now`. */
function isStale(mtime: Date, now: Date, cleanupAfterDays: number): boolean {
  const cutoff = now.getTime() - cleanupAfterDays * MS_PER_DAY;
  return mtime.getTime() < cutoff;
}

/** True when a `git worktree remove` failure says the path is not a working tree. */
function isNotAWorkingTree(err: unknown): boolean {
  const e = err as { message?: string; stderr?: string } | null;
  return `${e?.message ?? ""}\n${e?.stderr ?? ""}`.includes(
    "is not a working tree",
  );
}

// ─── Core logic ───────────────────────────────────────────────────────────────

/**
 * Scan worktrees/ for directories that have gone stale (older than the
 * policy's cleanup_after_days) and force-remove each one via the injected
 * removeWorktree dep. No-ops entirely (zero fs/git calls beyond reading the
 * policy) when cleanup_merged_worktrees is false.
 *
 * A dirname whose prefix matches no scoped repo is skipped defensively
 * (logged, not fatal). A single directory's removeWorktree failure is
 * caught and logged; it does not abort processing of the remaining
 * directories — mirrors pr-state-reconciler.ts's reconcilePrState per-record
 * continue-on-error isolation.
 */
export async function reconcileStaleWorktrees(
  deps: WorktreeReaperDeps,
): Promise<void> {
  if (!(await deps.readCleanupMergedWorktrees())) return; // disabled — no fs/git calls at all

  const cleanupAfterDays = await deps.readCleanupAfterDays();
  const now = deps.clock.now();

  const dirs = deps.listWorktreeDirs();
  const scopedRepos = deps.getScopedRepos();

  for (const dirname of dirs) {
    if (!deps.hasGitEntry(dirname)) {
      await reapOrphanDir(deps, dirname, now, cleanupAfterDays);
      continue;
    }

    const repo = resolveOwningRepo(dirname, scopedRepos);
    if (repo === AMBIGUOUS_MATCH) {
      console.error(
        `[worktree-reaper] skipping ${dirname} — AMBIGUOUS: multiple distinct scoped org/repo entries normalize to the same bare repo name for this worktree dirname's prefix`,
      );
      continue;
    }
    if (repo === null) {
      console.error(
        `[worktree-reaper] skipping ${dirname} — no scoped repo matches this worktree dirname's prefix`,
      );
      continue;
    }

    try {
      const mtime = deps.statMtime(dirname);
      if (!isStale(mtime, now, cleanupAfterDays)) continue; // still fresh — leave untouched

      try {
        await deps.removeWorktree(repo, dirname);
      } catch (err) {
        if (!isNotAWorkingTree(err) || !deps.gitEntryIsDirectory(dirname)) {
          throw err;
        }
        // Stale standalone clone: real .git dir that git does not list as a
        // worktree. Delete with the same confined removal as orphan folders.
        await deps.removeOrphanDir(dirname);
        console.log(
          `[worktree-reaper] removed stale standalone clone ${dirname} (.git is a directory, not a registered worktree)`,
        );
      }
    } catch (err) {
      console.error(
        "[worktree-reaper]",
        `failed to reconcile worktree ${dirname}:`,
        errorMessage(err),
      );
    }
  }
}

/**
 * Deletes one stale orphan folder (no `.git` entry). Fresh folders are left
 * alone. A failure is logged and does not abort the rest of the batch.
 */
async function reapOrphanDir(
  deps: WorktreeReaperDeps,
  dirname: string,
  now: Date,
  cleanupAfterDays: number,
): Promise<void> {
  try {
    const mtime = deps.statMtime(dirname);
    if (!isStale(mtime, now, cleanupAfterDays)) return; // still fresh — leave untouched

    await deps.removeOrphanDir(dirname);
    console.log(
      `[worktree-reaper] removed orphan worktree dir ${dirname} (no .git entry, stale)`,
    );
  } catch (err) {
    console.error(
      "[worktree-reaper]",
      `failed to remove orphan worktree dir ${dirname}:`,
      errorMessage(err),
    );
  }
}

// ─── Production deps ──────────────────────────────────────────────────────────

interface BuildProductionDepsOptions {
  clock?: Clock;
  getScopedRepos?: () => string[];
  /** Workspace root to operate on. Defaults to resolveWorkspacePath(). */
  workspacePath?: string;
}

/**
 * Production deps for `reconcileStaleWorktrees()`. Reads the policy refs and
 * worktrees/ from the resolved workspace path, and shells out to `git
 * worktree remove --force` for the actual removal. Orphan folders (no `.git`
 * entry) are removed directly by `removeOrphanDir`.
 */
export function buildProductionDeps(
  opts?: BuildProductionDepsOptions,
): WorktreeReaperDeps {
  const workspacePath = opts?.workspacePath ?? resolveWorkspacePath();
  const worktreesRoot = join(workspacePath, "worktrees");

  return {
    readCleanupMergedWorktrees: () => readCleanupMergedWorktrees(workspacePath),
    readCleanupAfterDays: () => readCleanupAfterDays(workspacePath),
    listWorktreeDirs: () => {
      try {
        return readdirSync(worktreesRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory()) // symlinks are not directories here
          .map((entry) => entry.name);
      } catch {
        return [];
      }
    },
    getScopedRepos: opts?.getScopedRepos ?? (() => []),
    statMtime: (dirname: string) =>
      statSync(join(worktreesRoot, dirname)).mtime,
    hasGitEntry: (dirname: string) => {
      try {
        lstatSync(join(worktreesRoot, dirname, ".git"));
        return true;
      } catch {
        return false;
      }
    },
    gitEntryIsDirectory: (dirname: string) => {
      try {
        return lstatSync(join(worktreesRoot, dirname, ".git")).isDirectory();
      } catch {
        return false;
      }
    },
    removeOrphanDir: async (dirname: string) => {
      if (
        dirname === "" ||
        dirname === "." ||
        dirname === ".." ||
        dirname.includes("/") ||
        dirname.includes("\\")
      ) {
        throw new Error("refusing to remove non-plain worktree name");
      }
      // Resolve the real worktrees/ root and require the target to sit
      // directly under it. lstat (not stat) so a symlink entry is refused
      // rather than followed; rm with recursive does not descend symlinks.
      const realRoot = realpathSync(worktreesRoot);
      const target = join(realRoot, dirname);
      if (parentDir(target) !== realRoot) {
        throw new Error("refusing to remove path outside worktrees/");
      }
      if (!lstatSync(target).isDirectory()) {
        throw new Error("refusing to remove non-directory worktree entry");
      }
      rmSync(target, { recursive: true, force: true });
    },
    removeWorktree: async (repo: string, dirname: string) => {
      await execFileAsync("git", [
        "-C",
        join(workspacePath, "repos", repo),
        "worktree",
        "remove",
        join(worktreesRoot, dirname),
        "--force",
      ]);
    },
    clock: opts?.clock ?? SystemClock(),
  };
}
