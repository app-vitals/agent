/**
 * admin/src/audit-detail.ts
 * Detail guard for admin audit events. `detail` is a typed structure of key
 * names and ids, never free-form: strings are length-capped, `changed` entries
 * are kept only for an allowlist of non-secret setting names (string values
 * that look secret-bearing — a known secret prefix or `NAME=value` — are
 * dropped like any other unsafe entry), and everything
 * else is dropped with only the dropped key NAME recorded (never a value).
 * Env and token detail carries key names or ids only.
 */

export const AUDIT_DETAIL_MAX_STRING: number = 200;
export const AUDIT_DETAIL_MAX_LIST: number = 50;

/** Non-secret setting names whose new scalar value may be recorded. */
export const AUDIT_DETAIL_CHANGED_ALLOWLIST: readonly string[] = [
  "name",
  "displayName",
  "description",
  "enabled",
  "status",
  "model",
  "timezone",
  "schedule",
  "role",
];

/**
 * Further non-secret setting names recorded in `changes` (before and after)
 * for agent settings. Kept apart from the list above so that list's type
 * stays unchanged.
 */
export const AUDIT_DETAIL_SETTINGS_ALLOWLIST: readonly string[] = [
  "selfHosted",
  "specialty",
  "restrictSlackToMembers",
  "autoPostReviews",
  "allowSelfReview",
  "minConfidence",
  "maxFindings",
  "cleanupMergedWorktrees",
  "cleanupAfterDays",
  "reviewOnRequest",
  "reviewRetentionDays",
  "repoCount",
  "reviewAuthorAllowlistCount",
  "patchAuthorAllowlistCount",
  "maxAgents",
  "plan",
  "trialExpiresAt",
  // Secret store: how a secret reaches the agent ('broker' | 'exposed').
  "delivery",
];

export type AuditChangedScalar = string | number | boolean | null;

/** Before and after scalar of one allowlisted setting. */
export interface AuditChangedPair {
  before: AuditChangedScalar;
  after: AuditChangedScalar;
}

export interface AuditDetail {
  /** Generic key names touched (never values). */
  keys?: string[];
  /** Ids of affected records. */
  ids?: string[];
  /** Env var NAMES set/removed (never values). */
  envKeys?: string[];
  /** Env var NAMES created, updated and deleted by one write. */
  envCreated?: string[];
  envUpdated?: string[];
  envDeleted?: string[];
  /** Env var NAMES whose secret flag turned on or off. */
  envSecretOn?: string[];
  envSecretOff?: string[];
  /**
   * CFGUX-10.5: names of shared credentials (template item keys) the event
   * rotated; never values.
   */
  rotated?: string[];
  /** Token id (never the token string). */
  tokenId?: string;
  /** Token kind, e.g. `api` or `chat` (never the token string). */
  kind?: string;
  /** Member the event concerns: an email address or a membership id. */
  member?: string;
  /**
   * Surface a chat write came through (`mcp` for the admin chat API, where
   * `member` names the acting person).
   */
  origin?: string;
  /** Token label (free text; dropped when it looks secret-bearing). */
  label?: string;
  /** Allowlisted non-secret settings and their new scalar values. */
  changed?: Record<string, AuditChangedScalar>;
  /** Allowlisted non-secret settings with their before and after scalar values. */
  changes?: Record<string, AuditChangedPair>;
  /** Names of input keys that were dropped; never values. */
  dropped?: string[];
}

const LIST_KEYS = [
  "keys",
  "ids",
  "envKeys",
  "envCreated",
  "envUpdated",
  "envDeleted",
  "envSecretOn",
  "envSecretOff",
  "rotated",
] as const;
const ALLOWED = new Set<string>([
  ...AUDIT_DETAIL_CHANGED_ALLOWLIST,
  ...AUDIT_DETAIL_SETTINGS_ALLOWLIST,
]);

/** Names and ids are identifier-shaped (`@` allows plugin specs like `name@marketplace`); anything else (spaces, "=", quotes) may carry a value. */
const SAFE_IDENT = /^[A-Za-z0-9_.:/@-]{1,128}$/;
const SECRET_PREFIX_SOURCE =
  "(sk-|sk_|ghp_|gho_|ghs_|github_pat_|xox[a-z]-|bearer|eyJ|akia)";
const SECRET_PREFIX = new RegExp(`^${SECRET_PREFIX_SOURCE}`, "i");
/** A secret-prefixed token anywhere in free text (start or after a non-word char). */
const SECRET_TOKEN = new RegExp(`(^|[^A-Za-z0-9])${SECRET_PREFIX_SOURCE}`, "i");
/** `NAME=value` pairs in free text may carry a value. */
const KEY_VALUE = /[A-Za-z0-9_]+\s*=\s*\S/;

/** A member reference is an email address or an identifier-shaped id. */
const MEMBER_EMAIL =
  /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/;

function isSafeMember(s: string): boolean {
  return (MEMBER_EMAIL.test(s) && !SECRET_PREFIX.test(s)) || isSafeIdent(s);
}

function isSafeIdent(s: string): boolean {
  return SAFE_IDENT.test(s) && !SECRET_PREFIX.test(s);
}

/** Free-text `changed` values: reject anything that looks like it carries a secret. */
function isSafeChangedText(s: string): boolean {
  return !SECRET_TOKEN.test(s) && !KEY_VALUE.test(s);
}

/** A key name that is itself unsafe is recorded as a placeholder, never verbatim. */
function safeName(s: string): string {
  return isSafeIdent(s) ? s : "[unsafe-name]";
}

function safeScalar(v: unknown): AuditChangedScalar | undefined {
  if (v === null || typeof v === "number" || typeof v === "boolean") return v;
  return typeof v === "string" && isSafeChangedText(v) ? cap(v) : undefined;
}

function cap(s: string): string {
  return s.length > AUDIT_DETAIL_MAX_STRING
    ? s.slice(0, AUDIT_DETAIL_MAX_STRING)
    : s;
}

export function sanitizeAuditDetail(input: unknown): AuditDetail {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) {
    return { dropped: ["detail"] };
  }
  const src = input as Record<string, unknown>;
  const out: AuditDetail = {};
  const dropped: string[] = [];

  for (const key of Object.keys(src)) {
    const value = src[key];
    if ((LIST_KEYS as readonly string[]).includes(key)) {
      if (!Array.isArray(value)) {
        dropped.push(key);
        continue;
      }
      const strings = value.filter(
        (v): v is string => typeof v === "string" && isSafeIdent(v),
      );
      if (strings.length !== value.length) dropped.push(key);
      out[key as (typeof LIST_KEYS)[number]] = strings
        .slice(0, AUDIT_DETAIL_MAX_LIST)
        .map(cap);
    } else if (key === "tokenId") {
      if (typeof value === "string" && isSafeIdent(value)) out.tokenId = value;
      else dropped.push(key);
    } else if (key === "kind") {
      if (typeof value === "string" && isSafeIdent(value)) out.kind = value;
      else dropped.push(key);
    } else if (key === "member") {
      if (typeof value === "string" && isSafeMember(value)) out.member = value;
      else dropped.push(key);
    } else if (key === "origin") {
      if (typeof value === "string" && isSafeIdent(value)) out.origin = value;
      else dropped.push(key);
    } else if (key === "label") {
      if (typeof value === "string" && isSafeChangedText(value))
        out.label = cap(value);
      else dropped.push(key);
    } else if (key === "changed") {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        dropped.push(key);
        continue;
      }
      const changed: Record<string, AuditChangedScalar> = {};
      for (const [name, v] of Object.entries(value)) {
        const scalar =
          v === null || typeof v === "number" || typeof v === "boolean"
            ? v
            : typeof v === "string" && isSafeChangedText(v)
              ? cap(v)
              : undefined;
        if (ALLOWED.has(name) && scalar !== undefined) changed[name] = scalar;
        else dropped.push(`changed.${safeName(name)}`);
      }
      if (Object.keys(changed).length > 0) out.changed = changed;
    } else if (key === "changes") {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        dropped.push(key);
        continue;
      }
      const changes: Record<string, AuditChangedPair> = {};
      for (const [name, pair] of Object.entries(value)) {
        const p =
          pair !== null && typeof pair === "object"
            ? (pair as Record<string, unknown>)
            : {};
        const before = safeScalar(p.before);
        const after = safeScalar(p.after);
        if (ALLOWED.has(name) && before !== undefined && after !== undefined) {
          changes[name] = { before, after };
        } else dropped.push(`changes.${safeName(name)}`);
      }
      if (Object.keys(changes).length > 0) out.changes = changes;
    } else {
      dropped.push(safeName(key));
    }
  }
  if (dropped.length > 0) out.dropped = dropped.slice(0, AUDIT_DETAIL_MAX_LIST);
  return out;
}
