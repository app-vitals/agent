/**
 * runtime/tool-cache-cap.ts
 *
 * Periodic pass that keeps tool caches on the persistent volume within one
 * total budget (SHIPWRIGHT_AGENT_PACKAGE_CACHE_MAX_GB, default 10 GiB).
 *
 * Covered: each directory under <agent home>/cache, the Go module cache, and
 * the Cargo registry when it lives on the persistent volume. mise-installed
 * toolchains are not cache and are never touched. Over budget, the largest
 * caches are cleared first until the total fits.
 *
 * Safety: the pass only runs while no agent session is running, and holds an
 * exclusive section of the session tracker while it moves each cache aside, so
 * a session starting mid-clear waits instead of reading a half-deleted cache.
 * Sizes are measured with an async, yielding walk (never blocks the event
 * loop, even on slow network disks).
 */

import {
  chmod,
  lstat,
  mkdir,
  readdir,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { type SessionActivity, sessionActivity } from "./session-activity.ts";

export const DEFAULT_PACKAGE_CACHE_MAX_GB = 10;
const GIB = 1024 ** 3;
const YIELD_EVERY = 200;
const TRASH_DIR = ".tool-cache-trash";

export interface ToolCacheEntry {
  path: string;
  bytes: number;
}

/** Parses SHIPWRIGHT_AGENT_PACKAGE_CACHE_MAX_GB into bytes; invalid -> default. */
export function parsePackageCacheMaxBytes(raw: string | undefined): number {
  const gb = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  const valid =
    Number.isFinite(gb) && gb > 0 ? gb : DEFAULT_PACKAGE_CACHE_MAX_GB;
  return Math.floor(valid * GIB);
}

/** Picks the largest caches to clear until the remaining total fits maxBytes. */
export function selectCachesToClear(
  caches: readonly ToolCacheEntry[],
  maxBytes: number,
): ToolCacheEntry[] {
  let total = caches.reduce((sum, c) => sum + c.bytes, 0);
  if (total <= maxBytes) return [];
  const selected: ToolCacheEntry[] = [];
  for (const cache of [...caches].sort((a, b) => b.bytes - a.bytes)) {
    if (total <= maxBytes) break;
    selected.push(cache);
    total -= cache.bytes;
  }
  return selected;
}

const yieldToEventLoop = () => new Promise<void>((r) => setImmediate(r));

/** Disk usage of a tree, async and yielding. Symlinks are counted, not followed. */
export async function measureTreeBytes(root: string): Promise<number> {
  let total = 0;
  let visited = 0;
  const walk = async (path: string): Promise<void> => {
    if (++visited % YIELD_EVERY === 0) await yieldToEventLoop();
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(path);
    } catch {
      return;
    }
    total += st.blocks * 512;
    if (!st.isDirectory()) return;
    let names: string[];
    try {
      names = await readdir(path);
    } catch {
      return;
    }
    for (const name of names) await walk(join(path, name));
  };
  await walk(root);
  return total;
}

/** Removes a tree, restoring owner write bits first so read-only files go too. */
export async function removeTree(path: string): Promise<void> {
  let visited = 0;
  const walk = async (p: string): Promise<void> => {
    if (++visited % YIELD_EVERY === 0) await yieldToEventLoop();
    const st = await lstat(p);
    if (!st.isDirectory()) {
      await unlink(p);
      return;
    }
    await chmod(p, 0o755);
    for (const name of await readdir(p)) await walk(join(p, name));
    await rmdir(p);
  };
  await walk(path);
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep);
}

/** Cache directories to cap, with sizes. Never includes mise toolchains. */
export async function discoverToolCaches(
  agentHome: string,
  env: Record<string, string | undefined> = process.env,
): Promise<ToolCacheEntry[]> {
  const home = resolve(agentHome);
  const miseDir = join(home, "mise");
  const candidates: string[] = [];

  const cacheRoot = join(home, "cache");
  try {
    for (const name of await readdir(cacheRoot)) {
      const p = join(cacheRoot, name);
      if (await isDir(p)) candidates.push(p);
    }
  } catch {
    // no cache dir yet
  }

  const goModCache = resolve(env.GOMODCACHE ?? join(home, "go", "pkg", "mod"));
  const cargoHome = resolve(env.CARGO_HOME ?? join(env.HOME ?? home, ".cargo"));
  for (const p of [goModCache, join(cargoHome, "registry")]) {
    // Only the persistent volume, and never mise-managed toolchain dirs.
    if (!isInside(home, p) || p === miseDir || isInside(miseDir, p)) continue;
    if (await isDir(p)) candidates.push(p);
  }

  const unique = [...new Set(candidates)].filter(
    (p) => !candidates.some((other) => other !== p && isInside(other, p)),
  );
  const entries: ToolCacheEntry[] = [];
  for (const path of unique) {
    entries.push({ path, bytes: await measureTreeBytes(path) });
  }
  return entries;
}

/**
 * Clears a cache: moves it aside atomically (so nothing observes a partial
 * delete), recreates it empty, then deletes the moved-aside tree. Returns the
 * trash path via the callback so the caller can delete it after releasing the
 * session gate.
 */
async function moveAside(agentHome: string, path: string): Promise<string> {
  const trash = join(agentHome, TRASH_DIR);
  await mkdir(trash, { recursive: true });
  const dest = join(
    trash,
    `${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await chmod(path, 0o755);
  await rename(path, dest);
  await mkdir(path, { recursive: true });
  return dest;
}

export interface ToolCacheCapOptions {
  agentHome: string;
  /** Total budget in bytes. Defaults to the env var / 10 GiB. */
  maxBytes?: number;
  activity?: SessionActivity;
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
  /** Test seam: replaces cache discovery + measurement. */
  listCaches?: () => Promise<ToolCacheEntry[]>;
  /** Test seam: replaces the clear implementation. */
  clear?: (path: string) => Promise<void>;
}

export interface ToolCacheCapResult {
  skipped?: "busy";
  totalBytes: number;
  cleared: string[];
  failed: string[];
}

export async function runToolCacheCap(
  options: ToolCacheCapOptions,
): Promise<ToolCacheCapResult> {
  const activity = options.activity ?? sessionActivity;
  const env = options.env ?? process.env;
  const log = options.log ?? ((m: string) => console.log(m));
  const maxBytes =
    options.maxBytes ??
    parsePackageCacheMaxBytes(env.SHIPWRIGHT_AGENT_PACKAGE_CACHE_MAX_GB);
  const result: ToolCacheCapResult = { totalBytes: 0, cleared: [], failed: [] };

  if (activity.activeCount() > 0) {
    result.skipped = "busy";
    return result;
  }

  const caches = options.listCaches
    ? await options.listCaches()
    : await discoverToolCaches(options.agentHome, env);
  result.totalBytes = caches.reduce((s, c) => s + c.bytes, 0);
  const selected = selectCachesToClear(caches, maxBytes);
  if (selected.length === 0) return result;

  log(
    `[tool-cache-cap] ${result.totalBytes} bytes over budget ${maxBytes}; clearing ${selected.length} cache(s) largest first`,
  );
  for (const cache of selected) {
    // Re-check idleness per cache: a session may have started while measuring
    // or deleting the previous one. The exclusive section also makes a session
    // that starts mid-clear wait.
    const release = activity.tryBeginExclusive();
    if (!release) {
      result.skipped = "busy";
      log("[tool-cache-cap] session became active; stopping");
      break;
    }
    let trashed: string | undefined;
    try {
      if (options.clear) await options.clear(cache.path);
      else trashed = await moveAside(options.agentHome, cache.path);
    } catch (err) {
      result.failed.push(cache.path);
      log(
        `[tool-cache-cap] failed to clear ${cache.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
      release();
      continue;
    }
    release();
    result.cleared.push(cache.path);
    if (trashed) {
      try {
        await removeTree(trashed);
      } catch (err) {
        log(
          `[tool-cache-cap] failed to delete ${trashed}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  await sweepTrash(options.agentHome, log);
  return result;
}

/** Deletes leftovers from an earlier interrupted pass. */
async function sweepTrash(
  agentHome: string,
  log: (message: string) => void,
): Promise<void> {
  const trash = join(agentHome, TRASH_DIR);
  let names: string[];
  try {
    names = await readdir(trash);
  } catch {
    return;
  }
  for (const name of names) {
    try {
      await removeTree(join(trash, name));
    } catch (err) {
      log(
        `[tool-cache-cap] failed to sweep ${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
