/**
 * admin/src/agent-template-credential-routes.ts
 * CFGUX-10.5: the `credentialRoute` template item kind. One item per custom
 * credential route (key = the route name, the same name an agent's
 * AgentCredentialRoute row carries); the payload is the route definition:
 *
 *   { kind, upstream, policy, enabled, credentialValue, credentialSource?,
 *     urlEnvVar?, tokenEnvVar?, scopes?, publicUpstream? }
 *
 * `scopes` and `publicUpstream` are `npm` routes only. An agent has at most
 * one enabled npm route: a template holds one, and a hand-added one on the
 * agent wins over the template's (see planTemplateCredentialRoutes).
 *
 * A write that names neither env variable keeps the stored ones; null clears
 * them.
 *
 * A route may instead name a secret: `credentialSource: secret:NAME` with
 * `secretScope` `shared` or `agent` and no `credentialValue` (see
 * agent-template-secrets.ts), or a Google service account:
 * `credentialSource: google-service-account:EMAIL`, with neither (see
 * google-service-account-tokens.ts; the template service checks the allowlist).
 *
 * Otherwise validation is the agent API's (validateCredentialRouteInput),
 * restricted to a literal source: `credentialSource` may be omitted or `literal`; the
 * retired `agent-env:` source, `github-app` and `platform:` sources are a 422,
 * and so is a name a platform-generated route uses (those routes are built
 * from code for every agent and never stored, so a template never creates or
 * changes them).
 *
 * The literal is sealed with the same TokenCrypto as secret env values,
 * masked as "***" on every read (a "***" sent back keeps the stored value),
 * and opened only when the reconcile copies it onto an agent row (encrypted
 * again there). Messages name fields and the route name, never the literal.
 *
 * The reconcile pass (agent-template-reconcile.ts) classifies the agent's
 * rows with planTemplateCredentialRoutes(), with the MCP server semantics:
 * missing routes are created with source `template`, template rows are
 * updated in place, orphans deleted, custom rows (admin edits and tombstones)
 * never modified, and an enabled custom row that already equals the template
 * is adopted. A template row whose literal changes is reported as rotated, by
 * name only.
 */

import { googleServiceAccountOf } from "@app-vitals/agent-lib/credential-source";
import {
  type CredentialRouteKind,
  type CredentialRoutePolicy,
  MASKED_CREDENTIAL,
  validateCredentialRouteInput,
} from "./agent-credential-routes.ts";
import {
  DEFAULT_CREDENTIAL_ROUTE_NAMES,
  GH_CREDENTIAL_ROUTE_NAME,
  GIT_CREDENTIAL_ROUTE_NAME,
} from "./default-credential-routes.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { SECRET_SOURCE_PREFIX } from "./secret-references.ts";
import {
  isTemplateSecretScope,
  type TemplateSecretScope,
} from "./agent-template-secrets.ts";
import type { TokenCrypto } from "./token-crypto.ts";

/** Names of the routes the platform generates for every agent. */
export const PLATFORM_CREDENTIAL_ROUTE_NAMES: readonly string[] = [
  ...DEFAULT_CREDENTIAL_ROUTE_NAMES,
  GIT_CREDENTIAL_ROUTE_NAME,
  GH_CREDENTIAL_ROUTE_NAME,
];

/** True when `name` is (case-insensitively) a platform-generated route name. */
export function isPlatformCredentialRouteName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return PLATFORM_CREDENTIAL_ROUTE_NAMES.some((n) => n.toLowerCase() === lower);
}

/** A validated, normalized `credentialRoute` payload (literal in plaintext). */
export interface CredentialRouteTemplatePayload {
  kind: CredentialRouteKind;
  upstream: string;
  policy: CredentialRoutePolicy;
  enabled: boolean;
  /** The shared literal (or the mask "***", resolved by the template service). */
  credentialValue: string;
  /** Null: the write clears the stored name; absent: it does not say. */
  urlEnvVar?: string | null;
  tokenEnvVar?: string | null;
  /** `npm` items only. */
  scopes?: string[];
  publicUpstream?: string;
}

/** A validated `credentialRoute` payload that names a secret: no value. */
export interface SecretCredentialRouteTemplatePayload {
  kind: CredentialRouteKind;
  upstream: string;
  policy: CredentialRoutePolicy;
  enabled: boolean;
  /** `secret:NAME`. */
  credentialSource: string;
  secretScope: TemplateSecretScope;
  urlEnvVar?: string | null;
  tokenEnvVar?: string | null;
  /** `npm` items only. */
  scopes?: string[];
  publicUpstream?: string;
}

/** A validated `credentialRoute` payload that names a Google service account. */
export interface GoogleCredentialRouteTemplatePayload {
  kind: CredentialRouteKind;
  upstream: string;
  policy: CredentialRoutePolicy;
  enabled: boolean;
  /** `google-service-account:EMAIL`. */
  credentialSource: string;
  urlEnvVar?: string | null;
  tokenEnvVar?: string | null;
}

/** The Google service account a stored or posted item names, else null. */
export function templateGoogleServiceAccount(payload: unknown): string | null {
  const source = isRecord(payload) ? payload.credentialSource : undefined;
  return typeof source === "string" ? googleServiceAccountOf(source) : null;
}

function fail(message: string): never {
  throw new UnprocessableEntityError(message);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The validated npm fields, absent on other kinds. */
function npmPayloadFields(v: { scopes?: string[]; publicUpstream?: string }): {
  scopes?: string[];
  publicUpstream?: string;
} {
  return v.scopes === undefined
    ? {}
    : { scopes: v.scopes, publicUpstream: v.publicUpstream };
}

/** An item or row that would be the agent's enabled npm route. */
function isEnabledNpm(v: { kind?: unknown; enabled?: unknown }): boolean {
  return v.kind === "npm" && v.enabled !== false;
}

/** A template item as the one-npm-route rule reads it. */
export interface TemplateNpmRouteCandidate {
  kind: string;
  key: string;
  payload?: unknown;
}

/**
 * 422 when `items` (a template's items after a write) hold a second enabled
 * npm credential route: agents may have only one.
 */
export function assertOneTemplateNpmRoute(
  items: readonly TemplateNpmRouteCandidate[],
): void {
  const names = items
    .filter(
      (it) =>
        it.kind === "credentialRoute" &&
        isRecord(it.payload) &&
        isEnabledNpm(it.payload),
    )
    .map((it) => it.key);
  if (names.length > 1) {
    fail(
      `credentialRoute ${names.join(", ")}: a template can have only one npm route, because npm can redirect only one private registry per agent. Put every scope on one route`,
    );
  }
}

/**
 * Validates a `credentialRoute` item (key = route name) with the agent API's
 * rules, a literal source only and no platform-generated name, and returns
 * the normalized payload. A literal sent as the mask "***" passes here; the
 * template service resolves it against the stored item. Throws
 * UnprocessableEntityError (422); messages never carry the literal.
 */
export function normalizeCredentialRouteTemplateItem(
  key: string,
  payload: Record<string, unknown>,
): CredentialRouteTemplatePayload {
  if (isPlatformCredentialRouteName(key)) {
    fail(
      `credentialRoute ${key}: the name is used by a platform-generated route; choose another name`,
    );
  }
  const source = payload.credentialSource;
  if (source !== undefined && source !== "literal") {
    const raw = typeof source === "string" ? source : "";
    const named = raw.startsWith("agent-env:")
      ? "agent-env"
      : raw === "github-app"
        ? "github-app"
        : raw.startsWith("platform:")
          ? "platform"
          : null;
    fail(
      named
        ? `credentialRoute ${key}: credentialSource ${named} is not allowed in a template; use secret:NAME with secretScope shared or agent`
        : `credentialRoute ${key}: credentialSource must be secret:NAME, with secretScope shared or agent, in a template`,
    );
  }
  const { credentialSource: _source, ...rest } = payload;
  const v = validateCredentialRouteInput({
    ...rest,
    name: key,
    credentialSource: "literal",
  });
  if (v.literal === null) {
    fail("credentialValue is required for a literal credentialSource");
  }
  return {
    kind: v.kind,
    upstream: v.upstream,
    policy: v.policy,
    enabled: v.enabled,
    credentialValue: v.literal,
    ...npmPayloadFields(v),
    ...(payload.urlEnvVar !== undefined
      ? { urlEnvVar: v.urlEnvVar ?? null }
      : {}),
    ...(payload.tokenEnvVar !== undefined
      ? { tokenEnvVar: v.tokenEnvVar ?? null }
      : {}),
  };
}

/**
 * Validates a `credentialRoute` item of any form: a `secret:NAME` or
 * `google-service-account:EMAIL` reference, or a literal
 * (normalizeCredentialRouteTemplateItem). Throws
 * UnprocessableEntityError (422).
 */
export function normalizeTemplateCredentialRoute(
  key: string,
  payload: Record<string, unknown>,
):
  | CredentialRouteTemplatePayload
  | SecretCredentialRouteTemplatePayload
  | GoogleCredentialRouteTemplatePayload {
  const source = payload.credentialSource;
  const google = templateGoogleServiceAccount(payload) !== null;
  if (
    typeof source !== "string" ||
    !(google || source.startsWith(SECRET_SOURCE_PREFIX)) ||
    isPlatformCredentialRouteName(key)
  ) {
    return normalizeCredentialRouteTemplateItem(key, payload);
  }
  const { secretScope, ...rest } = payload;
  if (google && secretScope !== undefined) {
    fail(
      `credentialRoute ${key}: secretScope is only allowed with a secret reference`,
    );
  }
  if (!google && !isTemplateSecretScope(secretScope)) {
    fail(
      `credentialRoute ${key}: a secret reference needs secretScope shared or agent`,
    );
  }
  const v = validateCredentialRouteInput({ ...rest, name: key });
  return {
    kind: v.kind,
    upstream: v.upstream,
    policy: v.policy,
    enabled: v.enabled,
    credentialSource: source,
    ...(isTemplateSecretScope(secretScope) ? { secretScope } : {}),
    ...npmPayloadFields(v),
    ...(payload.urlEnvVar !== undefined
      ? { urlEnvVar: v.urlEnvVar ?? null }
      : {}),
    ...(payload.tokenEnvVar !== undefined
      ? { tokenEnvVar: v.tokenEnvVar ?? null }
      : {}),
  };
}

/**
 * The payload to store: one that names neither env variable keeps those of
 * `prior`, so a write that does not know them (the templates form) does not
 * clear them. 422 when the kept names do not fit the new kind.
 */
export function keepCredentialRouteEnvVars(
  key: string,
  payload: Record<string, unknown>,
  prior: unknown,
): Record<string, unknown> {
  if (payload.urlEnvVar !== undefined || payload.tokenEnvVar !== undefined) {
    return payload;
  }
  const before = isRecord(prior) ? prior : {};
  const kept = {
    ...(typeof before.urlEnvVar === "string"
      ? { urlEnvVar: before.urlEnvVar }
      : {}),
    ...(typeof before.tokenEnvVar === "string"
      ? { tokenEnvVar: before.tokenEnvVar }
      : {}),
  };
  if (payload.kind !== "http" && Object.keys(kept).length > 0) {
    fail(
      `credentialRoute ${key}: urlEnvVar and tokenEnvVar are only allowed for http routes; send them as null to clear`,
    );
  }
  return { ...payload, ...kept };
}

/** The payload with the literal replaced by the mask. */
export function maskCredentialRoutePayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (payload.credentialValue === undefined) return payload;
  return { ...payload, credentialValue: MASKED_CREDENTIAL };
}

/**
 * The sealed literal to store: the mask keeps the stored (still sealed)
 * value from `prior`; any other value is encrypted. 422 for the mask with
 * nothing stored, naming the item, never a value.
 */
export function sealCredentialRouteLiteralKeepingMasked(
  key: string,
  value: string,
  prior: unknown,
  crypto: TokenCrypto,
): string {
  if (value !== MASKED_CREDENTIAL) return crypto.encrypt(value);
  const kept = isRecord(prior) ? prior.credentialValue : undefined;
  if (typeof kept !== "string") {
    fail(
      `credentialRoute ${key}: "${MASKED_CREDENTIAL}" is the mask for an existing credential; send the real value`,
    );
  }
  return kept;
}

// ─── Row classification (the reconcile pass) ─────────────────────────────────

/** The AgentCredentialRoute row fields a template item sets. */
export interface CredentialRouteRowFields {
  kind: CredentialRouteKind;
  upstream: string;
  policy: CredentialRoutePolicy;
  enabled: boolean;
  /** Plaintext literal; null on a row with none (or one that does not decrypt). */
  literal: string | null;
  urlEnvVar?: string | null;
  tokenEnvVar?: string | null;
  /** Set for a `secret:NAME` route: the referenced secret. */
  secretName?: string;
  /** Set for a `google-service-account:EMAIL` route: the account. */
  googleServiceAccount?: string;
  /** The owner's approval of a shared reference's destination. */
  secretApproval?: string | null;
  /** `npm` items only. */
  scopes?: string[];
  publicUpstream?: string;
}

/** One existing row, with its literal decrypted. */
export interface CredentialRouteRowState extends CredentialRouteRowFields {
  id: string;
  name: string;
  source: string;
  sourceKind: string;
  /** False when the stored literal could not be decrypted (`literal` is then null). */
  literalReadable: boolean;
}

/** The row a template payload wants (from an opened, normalized payload). */
export function credentialRouteRowFieldsOf(
  payload: Record<string, unknown>,
): CredentialRouteRowFields {
  const p = payload as unknown as CredentialRouteTemplatePayload;
  const source = payload.credentialSource;
  const googleServiceAccount = templateGoogleServiceAccount(payload);
  return {
    ...(googleServiceAccount !== null ? { googleServiceAccount } : {}),
    ...(typeof source === "string" && source.startsWith(SECRET_SOURCE_PREFIX)
      ? { secretName: source.slice(SECRET_SOURCE_PREFIX.length) }
      : {}),
    kind: p.kind,
    upstream: p.upstream,
    policy: p.policy,
    enabled: p.enabled !== false,
    literal: typeof p.credentialValue === "string" ? p.credentialValue : null,
    ...(p.urlEnvVar ? { urlEnvVar: p.urlEnvVar } : {}),
    ...(p.tokenEnvVar ? { tokenEnvVar: p.tokenEnvVar } : {}),
    ...npmPayloadFields(p),
  };
}

/** Deep equality that ignores object key order. */
function same(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (isRecord(v)) {
      return Object.fromEntries(
        Object.entries(v)
          .filter(([, x]) => x !== undefined)
          .sort(([x], [y]) => x.localeCompare(y))
          .map(([k, x]) => [k, canon(x)]),
      );
    }
    return v;
  };
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

/** True when the row's definition (everything but `enabled` and the literal) matches. */
function sameDefinition(
  row: CredentialRouteRowState,
  want: CredentialRouteRowFields,
): boolean {
  const sameSource = want.googleServiceAccount
    ? row.googleServiceAccount === want.googleServiceAccount
    : want.secretName
      ? row.sourceKind === "secret" && row.secretName === want.secretName
      : row.sourceKind === "literal";
  return (
    sameSource &&
    row.kind === want.kind &&
    row.upstream === want.upstream &&
    (row.urlEnvVar ?? null) === (want.urlEnvVar ?? null) &&
    (row.tokenEnvVar ?? null) === (want.tokenEnvVar ?? null) &&
    (want.kind !== "npm" ||
      (same(row.scopes, want.scopes) &&
        row.publicUpstream === want.publicUpstream)) &&
    same(row.policy, want.policy)
  );
}

const sameLiteral = (
  row: CredentialRouteRowState,
  want: CredentialRouteRowFields,
): boolean => row.literalReadable && row.literal === want.literal;

/** What the reconcile does with the agent's credential route rows. */
export interface TemplateCredentialRoutePlan {
  /** Template routes with no row: created with source template. */
  create: { name: string; want: CredentialRouteRowFields }[];
  /** Template rows that differ from the template: updated in place. */
  update: { id: string; name: string; want: CredentialRouteRowFields }[];
  /** Enabled custom rows equal to the template: become source template. */
  adopt: { id: string; name: string }[];
  /** Template rows whose name no layer defines any more: deleted. */
  remove: { id: string; name: string }[];
  /** Custom rows (overrides and tombstones) for template names: never touched. */
  leftAlone: string[];
  /** Names of updated template rows whose literal changes (never values). */
  rotated: string[];
  /**
   * Template npm routes not applied because the agent keeps another enabled
   * npm route. Set only when non-empty.
   */
  npmBlocked?: string[];
}

export interface PlanTemplateCredentialRoutesOptions {
  /** The merged template's routes, name to wanted row fields. */
  template: ReadonlyMap<string, CredentialRouteRowFields>;
  rows: readonly CredentialRouteRowState[];
  /**
   * Template names whose item is skipped: its stored payload failed validation
   * or names a secret the agent cannot receive. Their rows are left alone
   * (never removed as orphans).
   */
  invalid?: ReadonlySet<string>;
}

/**
 * The one name that may be the agent's enabled npm route. A row the reconcile
 * does not rewrite (hand-added, or of a skipped item) keeps its place; else the
 * template route the agent already has, else the first by name.
 */
function templateNpmRouteName(
  opts: PlanTemplateCredentialRoutesOptions,
): string | undefined {
  const enabled = opts.rows.filter((r) => r.kind === "npm" && r.enabled);
  const kept = enabled.find(
    (r) => r.source !== "template" || opts.invalid?.has(r.name),
  );
  if (kept) return kept.name;
  const wanted = [...opts.template]
    .filter(([, want]) => isEnabledNpm(want))
    .map(([name]) => name)
    .sort();
  return (
    wanted.find((name) => enabled.some((r) => r.name === name)) ?? wanted[0]
  );
}

/** Classifies the agent's rows against the template (pure). */
export function planTemplateCredentialRoutes(
  opts: PlanTemplateCredentialRoutesOptions,
): TemplateCredentialRoutePlan {
  const plan: TemplateCredentialRoutePlan = {
    create: [],
    update: [],
    adopt: [],
    remove: [],
    leftAlone: [],
    rotated: [],
  };
  const byName = new Map(opts.rows.map((r) => [r.name, r]));
  const npmName = templateNpmRouteName(opts);
  for (const [name, want] of opts.template) {
    // Platform-generated routes are never stored by the template.
    if (isPlatformCredentialRouteName(name)) continue;
    const row = byName.get(name);
    if (
      isEnabledNpm(want) &&
      name !== npmName &&
      (!row || row.source === "template")
    ) {
      plan.npmBlocked = [...(plan.npmBlocked ?? []), name];
      continue;
    }
    if (!row) {
      plan.create.push({ name, want });
    } else if (row.source === "template") {
      const literalSame =
        !!want.secretName ||
        !!want.googleServiceAccount ||
        sameLiteral(row, want);
      if (
        row.enabled !== want.enabled ||
        !sameDefinition(row, want) ||
        (row.secretApproval ?? null) !== (want.secretApproval ?? null) ||
        !literalSame
      ) {
        plan.update.push({ id: row.id, name, want });
        if (!literalSame) plan.rotated.push(name);
      }
    } else if (
      // A row naming a secret or a Google account is never adopted: an adopted
      // row follows later template edits, which would move where it is sent.
      !want.secretName &&
      !want.googleServiceAccount &&
      row.enabled &&
      want.enabled &&
      sameDefinition(row, want) &&
      sameLiteral(row, want)
    ) {
      plan.adopt.push({ id: row.id, name });
    } else {
      plan.leftAlone.push(name);
    }
  }
  for (const row of opts.rows) {
    if (
      row.source === "template" &&
      !opts.template.has(row.name) &&
      !opts.invalid?.has(row.name) &&
      !isPlatformCredentialRouteName(row.name)
    ) {
      plan.remove.push({ id: row.id, name: row.name });
    }
  }
  return plan;
}
