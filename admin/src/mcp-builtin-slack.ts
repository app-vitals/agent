/**
 * admin/src/mcp-builtin-slack.ts
 * The built-in Slack MCP entry: its fixed name, the tool names the allowlist
 * may carry, and validation of its non-secret settings. The settings mirror
 * the runtime's SlackPolicyConfig (runtime/slack-mcp-policy.ts); the entry
 * stores no credential. Messages name fields, never values.
 */

import { UnprocessableEntityError } from "./errors.ts";

/** The only built-in kind today. */
// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const MCP_BUILTIN_KINDS = ["slack"] as const;
export type McpBuiltinKind = (typeof MCP_BUILTIN_KINDS)[number];

/** Fixed entry name: one built-in Slack entry per agent (names are unique). */
export const SLACK_BUILTIN_NAME: string = "slack";

/**
 * Tool names the built-in Slack backend exposes. Kept equal to the keys of
 * SLACK_TOOL_METHODS in runtime/slack-mcp-tools.ts (a unit test pins this).
 */
export const SLACK_BUILTIN_TOOLS: readonly string[] = [
  "post_message",
  "read_thread",
  "read_channel",
  "add_reaction",
  "remove_reaction",
  "lookup_user",
  "list_channels",
  "upload_file",
  "open_dm",
];

/** Non-secret policy settings of the built-in Slack entry. */
export interface SlackBuiltinSettings {
  /** When non-empty, only these channel ids may be used. */
  allowChannels: string[];
  /** Always refused; deny wins over allow. */
  denyChannels: string[];
  /** Allow <!channel>, <!here>, <!everyone> and user-group mentions. */
  allowBroadcast: boolean;
  /** Max calls per minute (positive integer); null keeps the runtime default. */
  rateLimitPerMin: number | null;
}

export function defaultSlackSettings(): SlackBuiltinSettings {
  return {
    allowChannels: [],
    denyChannels: [],
    allowBroadcast: false,
    rateLimitPerMin: null,
  };
}

const CHANNEL_ID_RE = /^[CGD][A-Z0-9]{2,}$/;
const SETTINGS_KEYS = new Set([
  "allowChannels",
  "denyChannels",
  "allowBroadcast",
  "rateLimitPerMin",
]);

function fail(message: string): never {
  throw new UnprocessableEntityError(message);
}

function channelList(field: string, value: unknown): string[] {
  if (!Array.isArray(value)) return fail(`settings.${field} must be an array`);
  const out: string[] = [];
  for (const item of value) {
    const id = typeof item === "string" ? item.trim().toUpperCase() : "";
    if (!CHANNEL_ID_RE.test(id)) {
      fail(`settings.${field} entries must be Slack channel ids`);
    }
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** Validates and normalizes settings; omitted fields take their defaults. */
export function validateSlackSettings(value: unknown): SlackBuiltinSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail("settings must be an object");
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!SETTINGS_KEYS.has(key)) fail(`settings.${key} is not a known setting`);
  }
  const out = defaultSlackSettings();
  if (raw.allowChannels !== undefined) {
    out.allowChannels = channelList("allowChannels", raw.allowChannels);
  }
  if (raw.denyChannels !== undefined) {
    out.denyChannels = channelList("denyChannels", raw.denyChannels);
  }
  if (raw.allowBroadcast !== undefined) {
    if (typeof raw.allowBroadcast !== "boolean") {
      fail("settings.allowBroadcast must be a boolean");
    }
    out.allowBroadcast = raw.allowBroadcast as boolean;
  }
  if (raw.rateLimitPerMin !== undefined && raw.rateLimitPerMin !== null) {
    const n = raw.rateLimitPerMin;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
      fail("settings.rateLimitPerMin must be a positive integer");
    }
    out.rateLimitPerMin = n as number;
  }
  return out;
}

/**
 * Tool allowlist for the built-in Slack entry: known tool names. The proxy
 * keeps only allowlisted tools, so an empty list exposes nothing; it is
 * rejected unless `allowEmpty` (an update that leaves an existing inert
 * entry's allowlist untouched).
 */
export function validateSlackToolAllowlist(
  list: readonly string[],
  allowEmpty = false,
): string[] {
  if (list.length === 0 && !allowEmpty) {
    fail("toolAllowlist must name at least one Slack tool");
  }
  for (const t of list) {
    if (!(SLACK_BUILTIN_TOOLS as readonly string[]).includes(t)) {
      fail("toolAllowlist entries must be known Slack tool names");
    }
  }
  return list.slice();
}
