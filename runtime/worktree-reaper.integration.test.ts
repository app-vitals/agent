/**
 * agent/src/runtime/worktree-reaper.integration.test.ts
 *
 * Integration tests for reconcileStaleWorktrees() against buildProductionDeps()
 * on a real temporary workspace: real readdir/lstat/stat, real rm, real mtimes
 * (set with utimes). `git worktree remove` is replaced by a recording stub so
 * no git repo is needed; the orphan-folder path (no .git entry) is fully real.
 *
 * Covers: deletion of a stale orphan folder, a fresh orphan folder kept, a
 * .git-linked folder still routed through removeWorktree, the "is not a
 * working tree" fallback (only a real .git directory is deleted, not a .git
 * file or symlink), and symlink safety
 * (an orphan folder containing a symlink to an outside directory, and a
 * top-level symlink under worktrees/ — the outside target must survive).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixedClock } from "./clock.ts";
import {
  buildProductionDeps,
  type RemoveWorktreeCall,
  reconcileStaleWorktrees,
  type WorktreeReaperDeps,
} from "./worktree-reaper.ts";

const NOW = new Date("2026-07-28T00:00:00.000Z");
const OLD = new Date("2026-07-01T00:00:00.000Z"); // 27 days before NOW
const FRESH = new Date("2026-07-27T00:00:00.000Z"); // 1 day before NOW

let root: string;
let workspace: string;
let worktrees: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "worktree-reaper-it-"));
  workspace = join(root, "workspace");
  worktrees = join(workspace, "worktrees");
  outside = join(root, "outside");
  mkdirSync(worktrees, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "keep.txt"), "outside target must survive\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Creates worktrees/<name>/ with the given files, then stamps its mtime. */
function makeWorktreeDir(
  name: string,
  opts: {
    files?: string[];
    gitFile?: boolean;
    gitDir?: boolean;
    gitSymlinkTo?: string;
    mtime: Date;
  },
): string {
  const dir = join(worktrees, name);
  mkdirSync(dir, { recursive: true });
  for (const f of opts.files ?? ["work.txt"]) {
    writeFileSync(join(dir, f), "data\n");
  }
  if (opts.gitFile) writeFileSync(join(dir, ".git"), "gitdir: /nowhere\n");
  if (opts.gitDir) {
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  }
  if (opts.gitSymlinkTo)
    symlinkSync(opts.gitSymlinkTo, join(dir, ".git"), "dir");
  // Set the dir's mtime last — creating entries above would bump it.
  utimesSync(dir, opts.mtime, opts.mtime);
  return dir;
}

/**
 * Production deps rooted at the temp workspace, with the policy reads pinned
 * (cleanup enabled, 14-day threshold) and removeWorktree replaced by a
 * recorder so no `git` is invoked.
 */
function makeDeps(opts?: { removeWorktreeError?: Error }): {
  deps: WorktreeReaperDeps;
  removeCalls: RemoveWorktreeCall[];
} {
  const removeCalls: RemoveWorktreeCall[] = [];
  const prod = buildProductionDeps({
    workspacePath: workspace,
    clock: FixedClock(NOW),
    getScopedRepos: () => ["example-repo"],
  });
  return {
    removeCalls,
    deps: {
      ...prod,
      readCleanupMergedWorktrees: async () => true,
      readCleanupAfterDays: async () => 14,
      removeWorktree: async (repo: string, dirname: string) => {
        removeCalls.push({ repo, dirname });
        if (opts?.removeWorktreeError) throw opts.removeWorktreeError;
      },
    },
  };
}

describe("reconcileStaleWorktrees (real filesystem)", () => {
  test("a stale orphan folder with no .git entry and no matching repo is deleted and its dirname logged", async () => {
    const dir = makeWorktreeDir("ghost-repo-feat-x", { mtime: OLD });
    const { deps, removeCalls } = makeDeps();
    const logged: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      await reconcileStaleWorktrees(deps);
    } finally {
      console.log = originalLog;
    }

    expect(existsSync(dir)).toBe(false);
    expect(removeCalls).toEqual([]);
    expect(logged.some((line) => line.includes("ghost-repo-feat-x"))).toBe(
      true,
    );
  });

  test("a stale orphan folder whose prefix matches a scoped repo is deleted directly", async () => {
    const dir = makeWorktreeDir("example-repo-feat-orphan", { mtime: OLD });
    const { deps, removeCalls } = makeDeps();

    await reconcileStaleWorktrees(deps);

    expect(existsSync(dir)).toBe(false);
    expect(removeCalls).toEqual([]);
  });

  test("a fresh orphan folder is kept", async () => {
    const dir = makeWorktreeDir("ghost-repo-feat-new", { mtime: FRESH });
    const { deps } = makeDeps();

    await reconcileStaleWorktrees(deps);

    expect(existsSync(dir)).toBe(true);
  });

  test("a stale folder with a .git entry still goes through removeWorktree, not the orphan path", async () => {
    const dir = makeWorktreeDir("example-repo-feat-linked", {
      mtime: OLD,
      gitFile: true,
    });
    const { deps, removeCalls } = makeDeps();

    await reconcileStaleWorktrees(deps);

    expect(removeCalls).toEqual([
      { repo: "example-repo", dirname: "example-repo-feat-linked" },
    ]);
    // The recording stub does not delete; the orphan path must not have either.
    expect(existsSync(dir)).toBe(true);
  });

  test("removeWorktree 'is not a working tree': only the folder whose .git is a real directory is removed", async () => {
    const cloneDir = makeWorktreeDir("example-repo-feat-clone", {
      mtime: OLD,
      gitDir: true,
    });
    const fileDir = makeWorktreeDir("example-repo-feat-gitfile", {
      mtime: OLD,
      gitFile: true,
    });
    // .git symlink to a real directory: stat would say "directory", lstat must not.
    const linkDir = makeWorktreeDir("example-repo-feat-gitlink", {
      mtime: OLD,
      gitSymlinkTo: outside,
    });
    const err = Object.assign(
      new Error("Command failed: git worktree remove --force"),
      {
        stderr: `fatal: '${cloneDir}' is not a working tree\n`,
      },
    );
    const { deps, removeCalls } = makeDeps({ removeWorktreeError: err });
    const originalError = console.error;
    console.error = () => {};
    try {
      await reconcileStaleWorktrees(deps);
    } finally {
      console.error = originalError;
    }

    expect(removeCalls.map((c) => c.dirname).sort()).toEqual([
      "example-repo-feat-clone",
      "example-repo-feat-gitfile",
      "example-repo-feat-gitlink",
    ]);
    expect(existsSync(cloneDir)).toBe(false);
    expect(existsSync(join(fileDir, ".git"))).toBe(true);
    expect(lstatSync(join(linkDir, ".git")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  test("symlink inside an orphan folder: the link is removed, the outside target and its file survive", async () => {
    const dir = join(worktrees, "ghost-repo-feat-sym");
    mkdirSync(dir, { recursive: true });
    symlinkSync(outside, join(dir, "escape"), "dir");
    writeFileSync(join(dir, "work.txt"), "data\n");
    utimesSync(dir, OLD, OLD);
    const { deps } = makeDeps();

    await reconcileStaleWorktrees(deps);

    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  test("top-level symlink under worktrees/ pointing outside is never followed or deleted through", async () => {
    const linkPath = join(worktrees, "ghost-repo-feat-link");
    symlinkSync(outside, linkPath, "dir");
    const { deps, removeCalls } = makeDeps();

    await reconcileStaleWorktrees(deps);

    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    expect(removeCalls).toEqual([]);
    // The symlink itself is not a directory entry under worktrees/ and is
    // never listed, so it is left exactly as it was.
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
  });
});

describe("removeOrphanDir guards (production deps, called directly)", () => {
  function prodDeps(): WorktreeReaperDeps {
    return buildProductionDeps({ workspacePath: workspace });
  }

  test("a symlink entry pointing outside is refused; link and outside target survive", async () => {
    const linkPath = join(worktrees, "ghost-link");
    symlinkSync(outside, linkPath, "dir");

    await expect(prodDeps().removeOrphanDir("ghost-link")).rejects.toThrow(
      /non-directory/,
    );

    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  test("a '..' name is refused and the workspace is untouched", async () => {
    await expect(prodDeps().removeOrphanDir("..")).rejects.toThrow(/non-plain/);

    expect(existsSync(worktrees)).toBe(true);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  test("a regular file entry is refused and left in place", async () => {
    const filePath = join(worktrees, "ghost-file");
    writeFileSync(filePath, "not a directory\n");

    await expect(prodDeps().removeOrphanDir("ghost-file")).rejects.toThrow(
      /non-directory/,
    );

    expect(existsSync(filePath)).toBe(true);
  });
});
