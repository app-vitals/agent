/**
 * runtime/session-activity.ts
 *
 * Tracks running agent sessions (every `claude` invocation: cron, loop, Slack
 * and chat runs all go through claude.ts) and gates exclusive maintenance such
 * as tool-cache clearing. A maintenance pass may only begin while no session
 * is running, and a session that starts during a pass waits for it to finish
 * so it never reads a half-deleted cache.
 */

export interface SessionActivity {
  /** Number of sessions currently running. */
  activeCount(): number;
  /** True while an exclusive section is in progress. */
  isExclusive(): boolean;
  /**
   * Registers a session start. Waits while an exclusive section is in
   * progress. Resolves to a release function (idempotent) to call when the
   * session ends.
   */
  beginSession(): Promise<() => void>;
  /**
   * Starts an exclusive section if no session is running and none is already
   * exclusive. Returns a release function, or null when not idle.
   */
  tryBeginExclusive(): (() => void) | null;
}

export function createSessionActivity(): SessionActivity {
  let active = 0;
  let exclusive = false;
  let waiters: Array<() => void> = [];

  return {
    activeCount: () => active,
    isExclusive: () => exclusive,
    async beginSession() {
      while (exclusive) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      active++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active--;
      };
    },
    tryBeginExclusive() {
      if (exclusive || active > 0) return null;
      exclusive = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        exclusive = false;
        const pending = waiters;
        waiters = [];
        for (const resolve of pending) resolve();
      };
    },
  };
}

/** The process-wide tracker used by claude.ts and the tool-cache cap pass. */
export const sessionActivity: SessionActivity = createSessionActivity();
