/**
 * runtime/condition-messages.ts
 *
 * Tells someone on Slack when a login condition starts and when it ends: the
 * agent's alert channel (`SLACK_ALERT_CHANNEL`), else its owner
 * (`SLACK_OWNER_USER`) by DM. A rate limit never sends.
 *
 * One message per outage. A login that fails again within ten minutes of
 * working is quiet unless it stays broken past that window; one that was only
 * replaced has not worked yet, so its failure is sent at once. After a restart the
 * conditions last reported to the admin are "carried": already announced, and
 * ended only by an explicit `end()` or by a switch to another runtime, never by
 * the empty in-process list.
 *
 * The wording is fixed. A condition's `reason` is never sent.
 */

import type { AgentConfigFixLinks } from "@app-vitals/agent-admin";
import type { AgentConditionType } from "@app-vitals/agent-lib/agent-condition-types";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import type { WebClient } from "@slack/web-api";
import {
  type AgentCondition,
  type AgentConditions,
  type ConditionPauses,
  conditionKey,
} from "./agent-conditions.ts";
import type { RuntimeKind } from "./agent-run/types.ts";
import type { Clock } from "./clock.ts";
import {
  CONDITIONS_TICK_MS,
  type ConditionsReporter,
} from "./conditions-reporter.ts";
import { sendOwnerDm } from "./startup-dm.ts";

/** A login that fails again this soon after working is not announced yet. */
const QUIET_AFTER_RECOVERY_MS = 10 * 60_000;

/** A condition the agent reported before it restarted. */
export interface RestoredCondition {
  type: string;
  runtime?: RuntimeKind;
  startedAt: Date;
  endsAt?: Date;
}

interface LoginWording {
  pauses: ConditionPauses;
  link: keyof AgentConfigFixLinks;
  /** The login's name, for the model login of one runtime. */
  broken: (login: string) => string;
  until: string;
  works: (login: string) => string;
  /** Used after another login recovers. */
  stillBroken: (login: string) => string;
}

const UNTIL_WORKS = "until it is replaced or works again";

const WORDING: Partial<Record<AgentConditionType, LoginWording>> = {
  "model-login-rejected": {
    pauses: "all",
    link: "modelLogin",
    broken: (login) => `The ${login} login was rejected.`,
    until: UNTIL_WORKS,
    works: (login) => `The ${login} login works again.`,
    stillBroken: (login) => `the ${login} login was rejected`,
  },
  "github-login-rejected": {
    pauses: "loop",
    link: "githubLogin",
    broken: () => "The GitHub login was rejected.",
    until: UNTIL_WORKS,
    works: () => "The GitHub login works again.",
    stillBroken: () => "the GitHub login was rejected",
  },
  "github-login-missing": {
    pauses: "loop",
    link: "githubLogin",
    broken: () => "No GitHub login is available to the agent.",
    until: "until one is",
    works: () => "A GitHub login is available again.",
    stillBroken: () => "no GitHub login is available",
  },
};

const wordingOf = (type: string): LoginWording | undefined =>
  WORDING[type as AgentConditionType];

const RUNTIME_NAMES: Record<RuntimeKind, string> = {
  claude: "Claude",
  codex: "Codex",
};

const loginName = (runtime?: RuntimeKind): string =>
  runtime ? RUNTIME_NAMES[runtime] : "model";

interface Entry {
  type: string;
  runtime?: RuntimeKind;
  wording: LoginWording;
  startedAt: Date;
  endsAt?: Date;
  /** Someone was told it is broken, and not yet that it works. */
  announced: boolean;
  current: boolean;
  recoveredAt?: number;
  /** Reported before a restart and not seen to start or end since. */
  carried: boolean;
  /** Ended because the agent switched runtime, not because the login works. */
  unused: boolean;
  /** Ended because the login was replaced; no run has tried the new one. */
  replaced: boolean;
}

export interface ConditionMessagesOptions {
  clock: Clock;
  /** Reads what was reported before this boot. A rejection means none. */
  restore?: () => Promise<readonly RestoredCondition[]>;
  getSlack: () => WebClient | undefined;
  /** Reads the live env on each send. Defaults to `process.env`. */
  getEnv?: () => Record<string, string | undefined>;
  getFixLinks?: () => AgentConfigFixLinks | undefined;
}

export interface ConditionMessages {
  /** Call with the current list on each change and on a timer. */
  sync(current: readonly AgentCondition[]): void;
  /** Call on every explicit `end()`, also one that changed nothing. */
  ended(type: string, runtime?: RuntimeKind): void;
  /** Call when a login changed, before the `end()` that follows from it. */
  loginReplaced(type: string, runtime?: RuntimeKind): void;
  /**
   * Call after each config sync, not before the first: until then the runtime
   * may be the default. Ends carried conditions of any other runtime, which no
   * run would end. Call it before ending current ones (`ModelLoginWatch`), so
   * their message says the login is unused, not that it works.
   */
  runtimeInUse(runtime: RuntimeKind): void;
  /** Resolves once the restore and the calls made so far are handled. */
  settled(): Promise<void>;
  /** Resolves once their messages are sent or given up on. */
  idle(): Promise<void>;
  /** Restored conditions that still count as current. */
  carried(): AgentCondition[];
}

export function createConditionMessages(
  opts: ConditionMessagesOptions,
): ConditionMessages {
  const { clock, getSlack, getEnv = () => process.env } = opts;
  const entries = new Map<string, Entry>();
  let sends: Promise<void> = Promise.resolve();
  /** Unknown until the first config sync. */
  let inUse: RuntimeKind | undefined;

  const isUnused = ({ runtime }: Entry): boolean =>
    inUse !== undefined && runtime !== undefined && runtime !== inUse;

  const passed = (endsAt: Date | undefined, now: Date): boolean =>
    endsAt !== undefined && endsAt <= now;

  async function restore(): Promise<void> {
    try {
      const now = clock.now();
      for (const c of (await opts.restore?.()) ?? []) {
        const wording = wordingOf(c.type);
        if (!wording || passed(c.endsAt, now)) continue;
        entries.set(conditionKey(c.type, c.runtime), {
          ...c,
          wording,
          announced: true,
          current: false,
          carried: true,
          unused: false,
          replaced: false,
        });
      }
    } catch (err) {
      console.warn(
        "[condition-messages] could not read the last reported conditions, a message may repeat:",
        errorMessage(err),
      );
    }
  }

  /** Events are handled one after another, behind the restore. */
  let events: Promise<void> = restore();

  function queue(handle: () => void): void {
    events = events.then(() => {
      try {
        handle();
      } catch (err) {
        console.error("[condition-messages] failed:", errorMessage(err));
      }
    });
  }

  /** Queues the message; false when there is nowhere to send it yet. */
  function send(text: string): boolean {
    const slack = getSlack();
    const env = getEnv();
    const channel = env.SLACK_ALERT_CHANNEL;
    const owner = env.SLACK_OWNER_USER;
    if (!slack || (!channel && !owner)) return false;
    sends = sends.then(async () => {
      try {
        if (channel) await slack.chat.postMessage({ channel, text });
        else await sendOwnerDm(slack, owner as string, text);
      } catch (err) {
        console.warn(
          "[condition-messages] Slack message failed (non-fatal):",
          errorMessage(err),
        );
      }
    });
    return true;
  }

  function startText(entry: Entry): string {
    const { wording } = entry;
    const what =
      wording.pauses === "all" ? "Scheduled runs are" : "The loop is";
    const link = opts.getFixLinks?.()?.[wording.link];
    const fix = link
      ? `Fix it: ${link}`
      : "Fix it on the agent's settings page in the admin console.";
    return `${wording.broken(loginName(entry.runtime))} ${what} paused ${wording.until}. ${fix}`;
  }

  function recoveryText(entry: Entry): string {
    const { wording } = entry;
    const name = loginName(entry.runtime);
    const ended = entry.unused
      ? `The agent no longer uses the ${name} login.`
      : entry.replaced
        ? `The ${name} login was replaced.`
        : wording.works(name);
    const others = [...entries.values()]
      .filter((e) => e !== entry && (e.current || e.carried))
      .map((e) => {
        const login = loginName(e.runtime);
        const what =
          e.wording.pauses === "loop"
            ? "the loop"
            : e.runtime
              ? `${login} runs`
              : "scheduled runs";
        return `${what} (${e.wording.stillBroken(login)})`;
      });
    if (others.length > 0) {
      return `${ended} Still paused: ${others.join("; ")}.`;
    }
    const resumed =
      wording.pauses === "all"
        ? "Scheduled runs have resumed"
        : "The loop has resumed";
    const untried = entry.replaced ? " and will show whether it works" : "";
    return `${ended} ${resumed}${untried}.`;
  }

  /** Sends whatever the entry's state now calls for. */
  function settle(entry: Entry, wasCurrent: boolean, now: number): void {
    if (entry.current) {
      const quiet =
        entry.recoveredAt !== undefined &&
        now - entry.recoveredAt < QUIET_AFTER_RECOVERY_MS;
      if (!entry.announced && !quiet) entry.announced = send(startText(entry));
      return;
    }
    if (entry.carried) return;
    // A replaced login has not worked yet, so its failure is not a repeat.
    const recoveredAt = entry.replaced ? undefined : now;
    if (wasCurrent) {
      entry.recoveredAt = recoveredAt;
      entry.unused = isUnused(entry);
    }
    // Stays announced, for a later tick, while there is nowhere to send.
    if (entry.announced && send(recoveryText(entry))) {
      entry.announced = false;
      entry.recoveredAt = recoveredAt;
    }
  }

  function apply(current: readonly AgentCondition[], now: Date): void {
    const wasCurrent = new Set<Entry>();
    for (const [key, entry] of entries) {
      if (entry.carried && passed(entry.endsAt, now)) entries.delete(key);
      if (entry.current) wasCurrent.add(entry);
      entry.current = false;
    }
    for (const { type, runtime, startedAt, endsAt } of current) {
      const wording = wordingOf(type);
      if (!wording) continue;
      const key = conditionKey(type, runtime);
      const existing = entries.get(key);
      entries.set(
        key,
        Object.assign(existing ?? { announced: false }, {
          type,
          runtime,
          wording,
          startedAt,
          endsAt,
          current: true,
          carried: false,
          unused: false,
          replaced: false,
        }),
      );
    }
    for (const entry of entries.values()) {
      settle(entry, wasCurrent.has(entry), now.getTime());
    }
  }

  return {
    sync(current) {
      const snapshot = [...current];
      const now = clock.now();
      queue(() => apply(snapshot, now));
    },

    ended(type, runtime) {
      const now = clock.now();
      queue(() => {
        const entry = entries.get(conditionKey(type, runtime));
        if (!entry?.carried) return;
        entry.carried = false;
        settle(entry, false, now.getTime());
      });
    },

    loginReplaced(type, runtime) {
      queue(() => {
        const entry = entries.get(conditionKey(type, runtime));
        if (!entry) return;
        entry.recoveredAt = undefined;
        if (entry.current) entry.replaced = true;
      });
    },

    runtimeInUse(runtime) {
      const now = clock.now();
      queue(() => {
        inUse = runtime;
        for (const entry of entries.values()) {
          if (!entry.carried || !isUnused(entry)) continue;
          entry.carried = false;
          entry.unused = true;
          settle(entry, false, now.getTime());
        }
      });
    },

    settled: () => events,
    idle: () => events.then(() => sends),

    carried() {
      const now = clock.now();
      return [...entries.values()]
        .filter((e) => e.carried && !passed(e.endsAt, now))
        .map((e) => ({
          type: e.type,
          pauses: e.wording.pauses,
          // Never reported or shown.
          reason: "",
          startedAt: e.startedAt,
          ...(e.runtime && { runtime: e.runtime }),
          ...(e.endsAt && { endsAt: e.endsAt }),
        }));
    },
  };
}

/**
 * Each report waits for the restore and keeps the carried conditions, so the
 * first one after a restart does not wipe what the admin holds.
 */
export function withCarriedConditions(
  reporter: ConditionsReporter,
  messages: ConditionMessages,
): ConditionsReporter {
  return {
    async report(current) {
      await messages.settled();
      const keys = new Set(current.map((c) => conditionKey(c.type, c.runtime)));
      const carried = messages
        .carried()
        .filter((c) => !keys.has(conditionKey(c.type, c.runtime)));
      await reporter.report([...current, ...carried]);
    },
  };
}

export interface StartConditionMessagesOptions {
  setIntervalFn?: typeof setInterval;
  tickMs?: number;
}

/**
 * Follows the list as it changes and on a timer, which sends what had to wait.
 * Returns the stop function.
 */
export function startConditionMessages(
  messages: ConditionMessages,
  conditions: AgentConditions,
  opts: StartConditionMessagesOptions = {},
): () => void {
  const setIntervalFn = opts.setIntervalFn ?? setInterval;
  const unsubscribe = conditions.onChange(messages.sync);
  const timer = setIntervalFn(() => {
    messages.sync(conditions.list());
  }, opts.tickMs ?? CONDITIONS_TICK_MS);
  return () => {
    unsubscribe();
    clearInterval(timer);
  };
}
