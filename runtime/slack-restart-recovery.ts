/**
 * runtime/slack-restart-recovery.ts
 *
 * Remembers the Slack messages being handled, so that the threads a restart
 * interrupted can be nudged at the next startup (slack.ts).
 *
 * One JSON file holds a record per message that has not been answered yet.
 * It contains message text: it is readable by its owner only, and no content
 * is ever logged. A failure to read or write it never blocks a message.
 */

import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type Clock, SystemClock } from "./clock.ts";

/** The system notice a nudge starts with. */
export const RESTART_NUDGE_TEXT: string =
  "[System notice, not from the user. A restart may have interrupted the message below. This is not approval or an answer to any question. Check what already happened before repeating anything. If it is handled, or you are waiting on the user, reply only [silent]. Otherwise continue.]";

/** Records older than this are dropped, nudged or not. */
export const DEFAULT_SLACK_PENDING_MAX_AGE_MS: number = 7 * 24 * 60 * 60 * 1000;

/** An accepted Slack message that has not been answered yet. */
export interface SlackPendingMessage {
  channel: string;
  ts: string;
  /** The thread the reply goes to (the message's own ts for a new thread). */
  threadTs: string;
  isDM: boolean;
  /** The sender line the prompt started with; empty when there was no sender. */
  sender: string;
  senderEmail?: string;
  text: string;
}

export interface SlackPendingStore {
  /** Records a message; false when it is already recorded (a redelivery). */
  add(message: SlackPendingMessage): Promise<boolean>;
  remove(channel: string, ts: string): Promise<void>;
  /**
   * Marks the records an earlier process left behind as nudged and returns
   * them by thread, oldest message first. Only the first call returns any.
   */
  claimInterrupted(): Promise<SlackPendingMessage[][]>;
}

export interface SlackPendingStoreOptions {
  file: string;
  clock?: Clock;
  maxAgeMs?: number;
}

/** What createSlackApp() needs to record messages and nudge threads. */
export interface SlackRestartRecovery {
  store: SlackPendingStore;
  /** True once shutdown began: a run that fails then keeps its record. */
  isStopping?: () => boolean;
  /** Receives the app's nudge function, to call once Slack has started. */
  bindNudge?: (nudge: () => Promise<void>) => void;
}

interface PendingRecord extends SlackPendingMessage {
  recordedAt: number;
  /** The process that recorded it. */
  owner: string;
  nudged?: boolean;
}

/** The prompt for one thread's nudge. */
export function buildNudgePrompt(
  messages: readonly SlackPendingMessage[],
): string {
  const lines = messages.map((m) => `${m.sender}${m.text}`);
  return `${RESTART_NUDGE_TEXT}\n\n${lines.join("\n")}`;
}

function isRecord(value: unknown): value is PendingRecord {
  const r = value as Partial<PendingRecord> | null;
  return (
    typeof r?.channel === "string" &&
    typeof r.ts === "string" &&
    typeof r.threadTs === "string" &&
    typeof r.sender === "string" &&
    typeof r.text === "string" &&
    typeof r.recordedAt === "number"
  );
}

/** The error code only: a message could quote the file's content. */
function errorCode(err: unknown): string {
  return (err as NodeJS.ErrnoException | undefined)?.code ?? "unknown";
}

export function createSlackPendingStore(
  options: SlackPendingStoreOptions,
): SlackPendingStore {
  const {
    file,
    clock = SystemClock(),
    maxAgeMs = DEFAULT_SLACK_PENDING_MAX_AGE_MS,
  } = options;
  const owner = randomUUID();
  let claimed = false;
  // Serializes read-modify-write, as sessions.ts does.
  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
    const next = queue.then(fn).catch((err: unknown) => {
      console.warn(
        `[slack] pending message record failed (${errorCode(err)}) — continuing`,
      );
      return fallback;
    });
    queue = next;
    return next;
  }

  async function load(): Promise<PendingRecord[]> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (err) {
      if (errorCode(err) === "ENOENT") return [];
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    if (!Array.isArray(parsed)) {
      console.warn("[slack] pending message file is corrupt — starting empty");
      return [];
    }
    const oldest = clock.now().getTime() - maxAgeMs;
    return parsed.filter(isRecord).filter((r) => r.recordedAt >= oldest);
  }

  /** Replaces the file in one step, so a kill cannot leave half of it. */
  async function save(records: PendingRecord[]): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify(records), { mode: 0o600 });
    // `mode` only applies to a new file; a leftover temp file keeps its own.
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  }

  const isMessage = (r: PendingRecord, channel: string, ts: string) =>
    r.channel === channel && r.ts === ts;

  return {
    add: (message) =>
      enqueue(async () => {
        const records = await load();
        if (records.some((r) => isMessage(r, message.channel, message.ts))) {
          return false;
        }
        const recordedAt = clock.now().getTime();
        await save([...records, { ...message, recordedAt, owner }]);
        return true;
      }, true),

    remove: (channel, ts) =>
      enqueue(async () => {
        const records = await load();
        await save(records.filter((r) => !isMessage(r, channel, ts)));
      }, undefined),

    claimInterrupted: () => {
      if (claimed) return Promise.resolve([]);
      claimed = true;
      return enqueue<SlackPendingMessage[][]>(async () => {
        const records = await load();
        const interrupted = records.filter(
          (r) => r.owner !== owner && !r.nudged,
        );
        for (const record of interrupted) record.nudged = true;
        // Saved before anything runs: a failed write means no nudge at all.
        await save(records);
        const threads = new Map<string, PendingRecord[]>();
        for (const record of interrupted.sort(
          (a, b) => Number(a.ts) - Number(b.ts),
        )) {
          const key = `${record.channel}:${record.threadTs}`;
          threads.set(key, [...(threads.get(key) ?? []), record]);
        }
        return [...threads.values()];
      }, []);
    },
  };
}
