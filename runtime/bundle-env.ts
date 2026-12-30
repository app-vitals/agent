/**
 * runtime/bundle-env.ts
 *
 * Keeps process.env in step with the config bundle, including removals: a var
 * the bundle stops supplying is put back to the value it had before the bundle
 * first set it, or deleted when it had none. A var the bundle never supplied is
 * never touched.
 *
 * The entrypoint applies the bundle before the server starts, so the server
 * cannot tell deployment values from bundle values on its own. The entrypoint
 * hands both over in BUNDLE_ENV_HANDOFF_VAR (encodeBundleEnvHandoff), and the
 * server reads and deletes it (createBundleEnvSync).
 *
 * Nothing here logs; only var names are ever returned.
 */

import { applyEnvToProcess } from "./anthropic-federation-guard.ts";

/** Internal: set by the entrypoint for the server process, not by operators. */
export const BUNDLE_ENV_HANDOFF_VAR: string = "SHIPWRIGHT_BUNDLE_ENV_HANDOFF";

type Env = Record<string, string | undefined>;

interface BundleEnvHandoff {
  /** Names of the vars the entrypoint applied from the bundle. */
  keys: string[];
  /** The value each had before, for those that had one. */
  shadowed: Record<string, string>;
}

interface EncodeBundleEnvHandoffOptions {
  /** The process env before the bundle was applied. */
  before: Readonly<Env>;
  /** The bundle env that was handed to the apply step. */
  bundleEnv: Readonly<Record<string, string>>;
  /** The process env after the apply step. */
  after: Readonly<Env>;
}

/** The BUNDLE_ENV_HANDOFF_VAR value describing one bundle apply. */
export function encodeBundleEnvHandoff(
  opts: EncodeBundleEnvHandoffOptions,
): string {
  // The apply step may skip vars (the federation guard does).
  const keys = Object.keys(opts.bundleEnv).filter(
    (key) => opts.after[key] === opts.bundleEnv[key],
  );
  const shadowed: Record<string, string> = {};
  for (const key of keys) {
    const previous = opts.before[key];
    if (previous !== undefined) shadowed[key] = previous;
  }
  const handoff: BundleEnvHandoff = { keys, shadowed };
  return JSON.stringify(handoff);
}

/** Tracked vars and their pre-bundle values; empty when absent or malformed. */
function decodeHandoff(
  raw: string | undefined,
): Map<string, string | undefined> {
  const tracked = new Map<string, string | undefined>();
  if (!raw) return tracked;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return tracked;
  }
  const { keys, shadowed } = (parsed ?? {}) as Partial<BundleEnvHandoff>;
  if (!Array.isArray(keys) || typeof shadowed !== "object" || !shadowed) {
    return tracked;
  }
  const previous = new Map(Object.entries(shadowed));
  if (![...keys, ...previous.values()].every((v) => typeof v === "string")) {
    return tracked;
  }
  for (const key of keys) tracked.set(key, previous.get(key));
  return tracked;
}

interface BundleEnvSyncOptions {
  /** Defaults to `process.env`. */
  processEnv?: Record<string, string | undefined>;
  /**
   * Runs after vars were removed or restored, before the bundle is applied, so
   * runtime defaults for them can be put back.
   */
  afterRemoval?: () => void;
}

/**
 * Applies one bundle env (the complete set, not a patch). Returns the names of
 * the vars whose value changed.
 */
interface BundleEnvSync {
  (env: Record<string, string>): string[];
  /**
   * Names of the vars the bundle supplies now: the entrypoint's until the
   * first sync, then those of the last one applied.
   */
  suppliedNames(): ReadonlySet<string>;
}

/**
 * Creates the server's sync. Reads BUNDLE_ENV_HANDOFF_VAR and deletes it from
 * the process env, so call it before anything spawns a child.
 */
export function createBundleEnvSync(
  opts: BundleEnvSyncOptions = {},
): BundleEnvSync {
  const processEnv = opts.processEnv ?? process.env;
  // Var name -> the value before the bundle first set it (undefined: none).
  const tracked = decodeHandoff(processEnv[BUNDLE_ENV_HANDOFF_VAR]);
  delete processEnv[BUNDLE_ENV_HANDOFF_VAR];

  const sync = (env: Record<string, string>) => {
    const changed: string[] = [];
    let removed = false;
    // Removals first, so the federation guard below also covers a restored
    // Anthropic credential.
    for (const [key, previous] of tracked) {
      if (Object.hasOwn(env, key)) continue;
      const current = processEnv[key];
      if (previous === undefined) delete processEnv[key];
      else processEnv[key] = previous;
      if (processEnv[key] !== current) changed.push(key);
      tracked.delete(key);
      removed = true;
    }
    if (removed) opts.afterRemoval?.();

    const untracked = Object.keys(env)
      .filter((key) => !tracked.has(key))
      .map((key) => [key, processEnv[key]] as const);
    changed.push(...applyEnvToProcess(env, { processEnv }));
    for (const [key, previous] of untracked) {
      if (processEnv[key] === env[key]) tracked.set(key, previous);
    }
    return changed;
  };
  return Object.assign(sync, {
    suppliedNames: () => new Set(tracked.keys()),
  });
}
