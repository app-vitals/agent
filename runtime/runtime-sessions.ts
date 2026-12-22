/**
 * Per-runtime views over one session store.
 *
 * A Claude session id and a Codex thread id are not interchangeable, and the
 * runtime can flip live between runs, so each runtime reads and writes its own
 * key namespace. Claude keeps the bare key, so existing `sessions.json` and
 * `chat-sessions.json` entries stay valid; every other runtime prefixes
 * `<runtime>:`. One file per store keeps the TTL pruner covering both.
 */
import type { RunSessionStore } from "./agent-run/supervisor.ts";
import type { RuntimeKind } from "./agent-run/types.ts";
import { resolveRuntime } from "./dispatching-runner.ts";
import { threadKey } from "./sessions.ts";

/** The key `runtime` stores `key` under. */
export function runtimeSessionKey(runtime: RuntimeKind, key: string): string {
  return runtime === "claude" ? key : `${runtime}:${key}`;
}

/** A view of `store` that only sees `runtime`'s keys. */
export function runtimeSessionStore(
  store: RunSessionStore,
  runtime: RuntimeKind,
): RunSessionStore {
  if (runtime === "claude") return store;
  const k = (key: string) => runtimeSessionKey(runtime, key);
  const view: RunSessionStore = {
    get: (key) => store.get(k(key)),
    set: (key, id) => store.set(k(key), id),
  };
  if (store.clear) {
    const clear = store.clear;
    view.clear = (key) => clear(k(key));
  }
  return view;
}

/**
 * A view that picks the namespace from the live runtime setting on every
 * call. For callers outside a runner (a cron result's thread session, the
 * Slack "has this thread a session" lookup) that must follow the runtime the
 * next run in that thread will use.
 */
export function liveRuntimeSessionStore(
  store: RunSessionStore,
  resolve: () => RuntimeKind = () => resolveRuntime(),
): RunSessionStore {
  return {
    get: (key) => runtimeSessionStore(store, resolve()).get(key),
    set: (key, id) => runtimeSessionStore(store, resolve()).set(key, id),
    clear: (key) => runtimeSessionStore(store, resolve()).clear?.(key),
  };
}

/**
 * The two thread-session hooks boot hands to the cron handler (record the
 * session a cron result's thread started) and the Slack listener (does this
 * thread already have a session). Both go through the live-runtime view, so a
 * Codex thread id never lands in the Claude namespace.
 */
export function threadSessionHooks(
  store: RunSessionStore,
  resolve?: () => RuntimeKind,
) {
  const live = liveRuntimeSessionStore(store, resolve);
  return {
    onSession: async (channel: string, ts: string, sessionId: string) => {
      await live.set(threadKey(channel, ts), sessionId);
    },
    hasSession: async (key: string) => live.get(key),
  };
}
