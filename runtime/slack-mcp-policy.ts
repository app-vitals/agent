/**
 * Pure policy for the Slack MCP backend: broadcast-mention blocking, channel
 * allow/deny lists, a per-minute rate limit, a text length cap and audit
 * records. No I/O; the clock and the audit sink are injected. Audit records
 * carry only the tool, the channel and the outcome, never message text or the
 * token.
 */

export class SlackPolicyError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SlackPolicyError";
  }
}

export interface SlackPolicyConfig {
  /** When non-empty, only these channel ids may be used. */
  allowChannels: string[];
  /** These channel ids are always refused (deny wins over allow). */
  denyChannels: string[];
  /** Max calls per rolling minute; 0 disables the limit. */
  rateLimitPerMin: number;
  /** Max characters of outgoing text; 0 disables the cap. */
  maxTextLength: number;
  /** Allow <!channel>, <!here>, <!everyone> and user-group mentions. */
  allowBroadcast: boolean;
}

export interface SlackAuditRecord {
  tool: string;
  channel: string;
  outcome: string;
}

export type SlackAuditSink = (record: SlackAuditRecord) => void;

export interface SlackPolicyOptions {
  config: SlackPolicyConfig;
  /** Clock in epoch milliseconds. */
  now: () => number;
  audit: SlackAuditSink;
}

export interface SlackPolicyCheck {
  tool: string;
  channel?: string;
  /** Outgoing text (post_message text, upload comment). */
  text?: string;
}

export interface SlackPolicy {
  /** Throws SlackPolicyError (and audits the denial) when the call is refused. */
  check(call: SlackPolicyCheck): void;
  /** Writes the audit line for a call that passed the policy. */
  record(tool: string, channel: string | undefined, outcome: string): void;
  /** True when the allow and deny lists permit the channel (no audit, no throw). */
  isChannelPermitted(channel: string): boolean;
}

export const DEFAULT_MAX_TEXT_LENGTH: number = 4000;
export const DEFAULT_RATE_LIMIT_PER_MIN: number = 30;

type EnvLike = Readonly<Record<string, string | undefined>>;

function csv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s.length > 0);
}

function nonNegInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Builds the policy config from the backend's non-secret env vars. */
export function parseSlackPolicyEnv(env: EnvLike): SlackPolicyConfig {
  return {
    allowChannels: csv(env.SLACK_MCP_ALLOW_CHANNELS),
    denyChannels: csv(env.SLACK_MCP_DENY_CHANNELS),
    rateLimitPerMin: nonNegInt(
      env.SLACK_MCP_RATE_LIMIT_PER_MIN,
      DEFAULT_RATE_LIMIT_PER_MIN,
    ),
    maxTextLength: nonNegInt(
      env.SLACK_MCP_MAX_TEXT_LENGTH,
      DEFAULT_MAX_TEXT_LENGTH,
    ),
    allowBroadcast: ["1", "true"].includes(
      (env.SLACK_MCP_ALLOW_BROADCAST ?? "").trim().toLowerCase(),
    ),
  };
}

const BROADCAST = /<!(?:channel|here|everyone)(?:\|[^>]*)?>/i;
const USER_GROUP = /<!subteam\^[^>|\s]+(?:\|[^>]*)?>/i;

/** Returns the broadcast or user-group mentions found in `text`. */
export function findBroadcastMentions(text: string): string[] {
  const out: string[] = [];
  for (const re of [BROADCAST, USER_GROUP]) {
    const g = new RegExp(re.source, "gi");
    for (const m of text.matchAll(g)) out.push(m[0]);
  }
  return out;
}

export function createSlackPolicy(opts: SlackPolicyOptions): SlackPolicy {
  const { config, now, audit } = opts;
  const calls: number[] = [];

  function deny(call: SlackPolicyCheck, code: string, message: string): never {
    audit({
      tool: call.tool,
      channel: call.channel ?? "-",
      outcome: `denied:${code}`,
    });
    throw new SlackPolicyError(code, message);
  }

  return {
    check(call) {
      const channel = call.channel?.toUpperCase();
      if (channel !== undefined) {
        if (config.denyChannels.includes(channel)) {
          deny(call, "channel_denied", "This channel is on the deny list.");
        }
        if (
          config.allowChannels.length > 0 &&
          !config.allowChannels.includes(channel)
        ) {
          deny(
            call,
            "channel_not_allowed",
            "This channel is not on the allow list.",
          );
        }
      }
      if (call.text !== undefined) {
        if (
          config.maxTextLength > 0 &&
          call.text.length > config.maxTextLength
        ) {
          deny(
            call,
            "text_too_long",
            `Text is ${call.text.length} characters; the limit is ${config.maxTextLength}.`,
          );
        }
        if (!config.allowBroadcast && findBroadcastMentions(call.text).length) {
          deny(
            call,
            "broadcast_blocked",
            "Broadcast mentions (<!channel>, <!here>, <!everyone>) and user-group mentions are blocked by policy.",
          );
        }
      }
      if (config.rateLimitPerMin > 0) {
        const t = now();
        while (calls.length > 0 && (calls[0] as number) <= t - 60_000) {
          calls.shift();
        }
        if (calls.length >= config.rateLimitPerMin) {
          deny(
            call,
            "rate_limited",
            `Rate limit of ${config.rateLimitPerMin} calls per minute reached; retry later.`,
          );
        }
        calls.push(t);
      }
    },
    isChannelPermitted(channel) {
      const id = channel.toUpperCase();
      if (config.denyChannels.includes(id)) return false;
      return (
        config.allowChannels.length === 0 || config.allowChannels.includes(id)
      );
    },
    record(tool, channel, outcome) {
      audit({ tool, channel: channel ?? "-", outcome });
    },
  };
}
