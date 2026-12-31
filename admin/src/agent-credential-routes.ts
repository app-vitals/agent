/**
 * admin/src/agent-credential-routes.ts
 * AgentCredentialRouteService — where an agent's outbound http/git/gh/npm calls
 * get their credential injected, so the agent itself never holds the value.
 *
 * A route has a name, a kind (http|git|gh|npm), an upstream URL, a credential
 * source and a method/path policy. The source is `platform:NAME`,
 * `github-app`, `secret:NAME`, `google-service-account:EMAIL` or a write-only
 * literal. A `secret:NAME` route
 * (http and git) is resolved by listResolved() from the agent's effective
 * secrets and served as a `literal`, so any runtime can use it; unresolved it
 * has no value and the broker refuses the call. See secret-references.ts for
 * who may point a route at a shared secret. A `google-service-account:EMAIL`
 * route (http, googleapis.com only) is served the same way, with a short-lived
 * read-only token minted by google-service-account-tokens.ts; the account must
 * be in the operator's allowlist on every save and every resolve. Literals are
 * encrypted with the same TokenCrypto (AES-256-GCM via
 * SHIPWRIGHT_ENCRYPTION_KEY) as AgentEnvService and AgentMcpServerService;
 * reads show them as `***`; only listResolved() decrypts, for the
 * runtime-only resolved endpoint. Validation messages name fields, never
 * values.
 *
 * Platform routes (CREDENTIAL-HIDING-10.1, on for every agent since 11.1):
 * list() and listResolved() also return the routes of every platform group
 * for every agent, new or existing, with no operator step and no per-agent
 * switch, generated from code by
 * generatePlatformCredentialRoutes (default-credential-routes.ts). They have
 * no stored row: their id is `platform:<name>`, so update and delete answer
 * 404, and createdAt/updatedAt are the agent's createdAt. The `api`
 * group's routes need the platform upstream URLs (a route with no URL is left
 * out); the `git` and `gh` groups' upstreams are fixed, so they need none.
 *
 * Collision rule: a generated route wins over a stored route of the same
 * name. Since the groups are always on, the stored row is left out of both views
 * (kept in the DB, unchanged, still updatable and deletable by id) and it
 * is not served while a generated route of that name exists. Who may call `resolved` is decided
 * by the endpoint and is the same for generated and stored routes.
 *
 * `npm` routes: `upstream` is a private package registry, sent the credential
 * for the packages of `scopes` only; everything else goes to `publicUpstream`
 * with none. They are read-only (GET and HEAD), and an agent has at most one
 * enabled, checked under a lock on the agent row (the template reconcile holds
 * the same lock).
 *
 * Template rows (CFGUX-10.5): a stored row carries `source` (`template` or
 * `custom`). The template reconcile writes `template` rows; any edit here
 * makes a row `custom`, and deleting a `template` row keeps it as a disabled
 * `custom` tombstone with its literal cleared, so the template does not add
 * it back.
 */

import { routeEnvVarNameProblem } from "@app-vitals/agent-lib/child-env";
import {
  googleServiceAccountOf,
  NPM_PUBLIC_REGISTRY_URL,
  PLATFORM_SOURCE_PREFIX,
  platformCredentialSource,
  platformRecordName,
} from "@app-vitals/agent-lib/credential-source";
import type { Prisma, PrismaClient } from "../prisma/client/client.ts";
import { MASKED_CREDENTIAL } from "./agent-mcp-server-contract.ts";
import {
  type AgentRuntimeCredentialService,
  resolveRuntimeCredentialsOrEmpty,
} from "./agent-runtime-credentials.ts";
import { type Clock, SystemClock } from "./clock.ts";
import {
  generatePlatformCredentialRoutes,
  PLATFORM_CREDENTIAL_ROUTE_GROUPS,
  PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX,
  type PlatformCredentialRouteUrls,
  type PlatformGitRouteOptions,
} from "./default-credential-routes.ts";
import {
  ApiError,
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import {
  assertGoogleServiceAccountAllowed,
  GoogleServiceAccountTokenError,
  type GoogleServiceAccountTokens,
  isGoogleApisUpstream,
  isGoogleServiceAccountEmail,
} from "./google-service-account-tokens.ts";
import {
  decideSecretApproval,
  headerSecretValue,
  loadReferencedSecrets,
  NO_ACCOUNT_SECRET_SCOPE,
  type ReferencedSecretStore,
  SECRET_SOURCE_PREFIX,
  type SecretReferenceScope,
  secretDestinationFingerprint,
} from "./secret-references.ts";
import { validateSecretName } from "./secret-store.ts";
import {
  failSecretRead,
  SecretDecryptError,
  type TokenCrypto,
} from "./token-crypto.ts";

export { MASKED_CREDENTIAL };

// ─── Types ────────────────────────────────────────────────────────────────────

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const CREDENTIAL_ROUTE_KINDS = ["http", "git", "gh", "npm"] as const;
export type CredentialRouteKind = (typeof CREDENTIAL_ROUTE_KINDS)[number];

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const CREDENTIAL_SOURCE_KINDS = [
  "platform",
  "github-app",
  "literal",
] as const;
export type CredentialSourceKind = (typeof CREDENTIAL_SOURCE_KINDS)[number];

/**
 * The retired `agent-env:KEY` source. No longer accepted as input or served,
 * but a not yet migrated row may still hold it: reads show it as
 * `agent-env:KEY`, and an update that leaves the source unchanged keeps it.
 */
const LEGACY_SOURCE_KIND = "agent-env" as const;

/** The stored `sourceKind` of a route that names a Google service account. */
const GOOGLE_SOURCE_KIND = "google-service-account";

export const CREDENTIAL_ROUTE_METHODS: readonly string[] = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
];

/** Method/path allowlist of a route. `methods: ["*"]` allows every method. */
export interface CredentialRoutePolicy {
  methods: string[];
  paths: string[];
  /** Additive method/path pairs, allowed on top of `methods x paths`. */
  rules?: CredentialRouteRule[];
}

export interface CredentialRouteRule {
  method: string;
  path: string;
}

export interface CreateAgentCredentialRouteInput {
  name: string;
  kind: CredentialRouteKind;
  upstream: string;
  /**
   * `platform:NAME`, `github-app`, `secret:NAME`,
   * `google-service-account:EMAIL` or `literal`.
   */
  credentialSource: string;
  /** Never a new literal (422); on update `***` keeps the stored one. */
  credentialValue?: string;
  policy: CredentialRoutePolicy;
  enabled?: boolean;
  /**
   * `http` routes only: a variable the runtime sets to the route's broker
   * address in the agent's env. Null or "" sets none.
   */
  urlEnvVar?: string | null;
  /** With `urlEnvVar`: a variable set to the placeholder token. */
  tokenEnvVar?: string | null;
  /** `npm` routes only, required there: the private registry's scopes. */
  scopes?: string[];
  /** `npm` routes only. Null or "" means the public npm registry. */
  publicUpstream?: string | null;
}

/**
 * Partial update. Omitted fields are unchanged. A stored literal is kept, never
 * replaced; changing `credentialSource` away from `literal` clears it.
 */
export type UpdateAgentCredentialRouteInput =
  Partial<CreateAgentCredentialRouteInput>;

export interface ValidatedCredentialRoute {
  name: string;
  kind: CredentialRouteKind;
  upstream: string;
  /** `agent-env` only for a legacy row kept by `keepLegacySource`. */
  sourceKind: CredentialSourceKind | "agent-env";
  sourceRef: string | null;
  /** The literal to encrypt; null when none was sent (or none applies). */
  literal: string | null;
  policy: CredentialRoutePolicy;
  enabled: boolean;
  urlEnvVar?: string;
  tokenEnvVar?: string;
  /**
   * Set for a `secret:NAME` source (stored with sourceKind `secret`);
   * `sourceKind` then reads `literal`, which is how it is served.
   */
  secretName?: string;
  /**
   * Set for a `google-service-account:EMAIL` source; `sourceKind` then reads
   * `literal`, as for a secret. The allowlist is checked by the services.
   */
  googleServiceAccount?: string;
  /** Set on `npm` routes only. */
  scopes?: string[];
  publicUpstream?: string;
}

export interface ValidateCredentialRouteOptions {
  /** A literal is already stored and may be kept when no value is sent. */
  keepLiteral?: boolean;
  /**
   * Accept the generated `platform:NAME` sources (task-store, admin, chat)
   * instead of the custom ones: for checking generated routes, never request
   * input.
   */
  allowPlatform?: boolean;
  /**
   * The stored `agent-env` key of a legacy row: a `credentialSource` of
   * exactly `agent-env:KEY` is kept as-is instead of being rejected.
   */
  keepLegacySource?: string;
}

interface AgentCredentialRouteRow {
  id: string;
  agentId: string;
  name: string;
  kind: string;
  upstream: string;
  sourceKind: string;
  sourceRef: string | null;
  literalEncrypted: string | null;
  policy: unknown;
  enabled: boolean;
  secretApproval?: string | null;
  urlEnvVar?: string | null;
  tokenEnvVar?: string | null;
  scopes?: string[] | null;
  publicUpstream?: string | null;
  /** CFGUX-10.5: "template" | "custom". */
  source?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * CFGUX-10.5: where a stored route row comes from. `template` rows are tracked
 * by the template reconcile; `custom` rows (the default) are never modified by it.
 */
export type CredentialRouteRowSource = "template" | "custom";

/** Read shape: never carries the literal. */
export interface AgentCredentialRouteView {
  id: string;
  agentId: string;
  name: string;
  kind: CredentialRouteKind;
  upstream: string;
  credentialSource: string;
  hasLiteral: boolean;
  policy: CredentialRoutePolicy;
  enabled: boolean;
  /** Set only on a route with its own env variables. */
  urlEnvVar?: string;
  tokenEnvVar?: string;
  /** CFGUX-10.5: optional so the exported shape stays additive. */
  source?: CredentialRouteRowSource;
  /** Set on `npm` routes only. */
  scopes?: string[];
  publicUpstream?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Wire shape of an admin read: a literal is shown as `***`. */
export interface AgentCredentialRouteWire {
  id: string;
  agentId: string;
  name: string;
  kind: CredentialRouteKind;
  upstream: string;
  credentialSource: string;
  credentialValue: string | null;
  policy: CredentialRoutePolicy;
  enabled: boolean;
  /** Set only on a route with its own env variables. */
  urlEnvVar?: string;
  tokenEnvVar?: string;
  /** CFGUX-10.5: optional so the exported shape stays additive. */
  source?: CredentialRouteRowSource;
  /** Set on `npm` routes only. */
  scopes?: string[];
  publicUpstream?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResolvedCredential {
  source: string;
  /** Decrypted value; null for `github-app` or an unset platform credential. */
  value: string | null;
}

/** Decrypted route for the runtime. Never log. */
export interface AgentCredentialRouteResolved {
  id: string;
  name: string;
  kind: CredentialRouteKind;
  upstream: string;
  policy: CredentialRoutePolicy;
  credential: ResolvedCredential;
  /** Set on `npm` routes only. */
  scopes?: string[];
  publicUpstream?: string;
}

/** Upstreams of the generated `api` group routes (see the module comment). */
export interface AgentCredentialRoutePlatformOptions {
  /** Upstreams of the generated routes: the URLs the agent pods receive. */
  urls: PlatformCredentialRouteUrls;
}

/** The slice of AgentEnvService the resolved view needs. */
export interface CredentialRouteEnvLookup {
  getValue(agentId: string, key: string): Promise<string | null>;
}

// ─── Validation ───────────────────────────────────────────────────────────────

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PATH_MAX = 512;
const LITERAL_MAX = 8192;

const INPUT_FIELDS: readonly string[] = [
  "name",
  "kind",
  "upstream",
  "credentialSource",
  "credentialValue",
  "policy",
  "enabled",
  "urlEnvVar",
  "tokenEnvVar",
  "scopes",
  "publicUpstream",
];

/** An npm scope, `@name`: lower case, and nothing a URL would escape. */
const NPM_SCOPE_RE = /^@[a-z0-9~-][a-z0-9._~-]{0,213}$/;
const NPM_SCOPES_MAX = 50;
const NPM_METHODS: readonly string[] = ["GET", "HEAD"];

function fail(message: string): never {
  throw new UnprocessableEntityError(message);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function rejectUnknownFields(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  prefix = "",
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`unknown field: ${prefix}${key}`);
  }
}

function hasControlChar(v: string): boolean {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function validatePath(p: unknown): string {
  if (typeof p !== "string" || p === "") {
    return fail("policy.paths entries must be non-empty strings");
  }
  if (p.length > PATH_MAX) {
    fail(`policy.paths entries must be at most ${PATH_MAX} characters`);
  }
  if (!p.startsWith("/")) fail("policy.paths entries must start with '/'");
  if (/[\s?#\\]/.test(p) || hasControlChar(p)) {
    fail("policy.paths entries must not contain whitespace, '?', '#' or '\\'");
  }
  const segments = p.slice(1).split("/");
  segments.forEach((seg, i) => {
    if (seg === "" && !(p === "/" && i === 0)) {
      fail("policy.paths entries must not contain empty segments");
    }
    if (seg === "." || seg === "..") {
      fail("policy.paths entries must not contain '.' or '..' segments");
    }
    if (seg.includes("*")) {
      if (seg === "**") {
        if (i !== segments.length - 1) {
          fail("'**' is only allowed as the last path segment");
        }
      } else if (seg !== "*") {
        fail("'*' must be a whole path segment");
      }
    }
  });
  return p;
}

function parseMethod(m: unknown, where: string): string {
  const up = typeof m === "string" ? m.trim().toUpperCase() : "";
  if (
    up !== "*" &&
    !(CREDENTIAL_ROUTE_METHODS as readonly string[]).includes(up)
  ) {
    fail(
      `${where} must be one of ${CREDENTIAL_ROUTE_METHODS.join(", ")} or '*'`,
    );
  }
  return up;
}

function parseRules(raw: unknown): CredentialRouteRule[] {
  if (!Array.isArray(raw)) return fail("policy.rules must be an array");
  const out: CredentialRouteRule[] = [];
  for (const r of raw) {
    if (!isPlainObject(r)) return fail("policy.rules entries must be objects");
    rejectUnknownFields(r, ["method", "path"], "policy.rules.");
    const rule = {
      method: parseMethod(r.method, "policy.rules method"),
      path: validatePath(r.path),
    };
    if (!out.some((o) => o.method === rule.method && o.path === rule.path)) {
      out.push(rule);
    }
  }
  return out;
}

/** Validates and normalizes a method/path policy; throws 422. */
export function parseCredentialRoutePolicy(
  raw: unknown,
): CredentialRoutePolicy {
  if (!isPlainObject(raw)) return fail("policy must be an object");
  rejectUnknownFields(raw, ["methods", "paths", "rules"], "policy.");
  const { methods, paths } = raw;
  const rules = raw.rules === undefined ? undefined : parseRules(raw.rules);
  // With `rules`, the methods x paths grid may be empty (pairs only).
  const gridOptional = rules !== undefined && rules.length > 0;
  if (!Array.isArray(methods) || (methods.length === 0 && !gridOptional)) {
    return fail("policy.methods must be a non-empty array");
  }
  if (!Array.isArray(paths) || (paths.length === 0 && !gridOptional)) {
    return fail("policy.paths must be a non-empty array");
  }
  if (rules !== undefined && rules.length === 0) {
    return fail("policy.rules must not be empty when given");
  }
  const outMethods: string[] = [];
  for (const m of methods) {
    const up = parseMethod(m, "policy.methods entries");
    if (!outMethods.includes(up)) outMethods.push(up);
  }
  if (outMethods.includes("*") && outMethods.length > 1) {
    fail("policy.methods '*' cannot be combined with other methods");
  }
  const outPaths: string[] = [];
  for (const p of paths) {
    const v = validatePath(p);
    if (!outPaths.includes(v)) outPaths.push(v);
  }
  return rules
    ? { methods: outMethods, paths: outPaths, rules }
    : { methods: outMethods, paths: outPaths };
}

export interface ParseCredentialSourceOptions {
  /** Accept the generated platform names instead of the custom ones. */
  allowPlatform?: boolean;
}

/**
 * 422 for a write that would store a new literal credential value. Called by
 * the request paths only (the service below and the template service): stored
 * literals still pass validateCredentialRouteInput, e.g. in the reconcile.
 * The message never holds the value.
 */
export function refuseNewLiteralCredential(
  routeName: string,
  secretMovesPath: string,
): never {
  return fail(
    `credential route ${routeName}: a new literal credentialValue is not accepted. Create a secret and set credentialSource to secret:NAME; to move an already stored value into a secret, use POST ${secretMovesPath}`,
  );
}

/**
 * Parses `github-app`, `literal` or `platform:NAME`; throws
 * 422. Request input may name only the runtime-held platform credentials
 * (slack-bot, groq, elevenlabs); the generated names (task-store, admin, chat)
 * are accepted only with `allowPlatform`.
 */
export function parseCredentialSource(
  raw: unknown,
  opts: ParseCredentialSourceOptions = {},
): {
  kind: CredentialSourceKind;
  ref: string | null;
} {
  const fmt =
    "credentialSource must be 'secret:NAME', 'google-service-account:EMAIL', 'platform:NAME', 'github-app' or 'literal'";
  if (typeof raw !== "string") return fail(fmt);
  if (raw === "github-app") return { kind: "github-app", ref: null };
  if (raw === "literal") return { kind: "literal", ref: null };
  if (raw.startsWith(PLATFORM_SOURCE_PREFIX)) {
    const name = raw.slice(PLATFORM_SOURCE_PREFIX.length);
    const platform = platformCredentialSource(name);
    const generated = platform !== null && !platform.runtimeCredential;
    if (!platform || generated !== (opts.allowPlatform === true)) {
      return fail("credentialSource platform name is not recognised");
    }
    return { kind: "platform", ref: name };
  }
  return fail(fmt);
}

function validateUpstream(
  kind: CredentialRouteKind,
  raw: unknown,
  field = "upstream",
): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    return fail(`${field} is required`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return fail(`${field} must be a valid URL`);
  }
  const okProtocols = kind === "http" ? ["http:", "https:"] : ["https:"];
  if (!okProtocols.includes(parsed.protocol)) {
    fail(
      kind === "http"
        ? `${field} must be an http(s) URL`
        : `${field} must be an https URL for git, gh and npm routes`,
    );
  }
  if (parsed.username || parsed.password) {
    fail(`${field} must not embed credentials; use credentialSource instead`);
  }
  if (parsed.search || parsed.hash) {
    fail(`${field} must not carry a query or fragment`);
  }
  return parsed.toString();
}

/**
 * The account of a `google-service-account:EMAIL` source, undefined for any
 * other source. Its token goes only to a Google API, over https.
 */
function parseGoogleServiceAccount(
  raw: unknown,
  kind: CredentialRouteKind,
  upstream: string,
): string | undefined {
  const email = typeof raw === "string" ? googleServiceAccountOf(raw) : null;
  if (email === null) return undefined;
  if (kind !== "http") {
    fail(
      "a google-service-account credentialSource is only allowed for http routes",
    );
  }
  if (!isGoogleServiceAccountEmail(email)) {
    fail(
      "credentialSource google-service-account needs a service account email (NAME@PROJECT.iam.gserviceaccount.com)",
    );
  }
  if (!isGoogleApisUpstream(upstream)) {
    fail(
      "a google-service-account credentialSource needs an https googleapis.com upstream",
    );
  }
  return email;
}

function parseNpmScopes(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail("scopes must be a non-empty array for npm routes");
  }
  if (raw.length > NPM_SCOPES_MAX) {
    fail(`scopes must have at most ${NPM_SCOPES_MAX} entries`);
  }
  const out: string[] = [];
  for (const scope of raw) {
    if (typeof scope !== "string" || !NPM_SCOPE_RE.test(scope)) {
      fail(
        "scopes entries must be lower-case npm scopes such as @example-scope",
      );
    }
    if (!out.includes(scope)) out.push(scope);
  }
  return out;
}

/** The npm-only fields: parsed for an npm route, refused on any other. */
function parseNpmFields(
  kind: CredentialRouteKind,
  input: Record<string, unknown>,
  policy: CredentialRoutePolicy,
): { scopes?: string[]; publicUpstream?: string } {
  const { scopes, publicUpstream } = input;
  const noPublic =
    publicUpstream === undefined ||
    publicUpstream === null ||
    publicUpstream === "";
  if (kind !== "npm") {
    const noScopes =
      scopes === undefined || (Array.isArray(scopes) && scopes.length === 0);
    if (!noScopes || !noPublic) {
      fail("scopes and publicUpstream are only allowed for npm routes");
    }
    return {};
  }
  const methods = [
    ...policy.methods,
    ...(policy.rules ?? []).map((r) => r.method),
  ];
  if (methods.some((m) => !NPM_METHODS.includes(m))) {
    fail("npm routes are read-only: policy methods must be GET or HEAD");
  }
  return {
    scopes: parseNpmScopes(scopes),
    // Normalized like any URL, the default included, so a value read back and
    // saved again does not change.
    publicUpstream: validateUpstream(
      kind,
      noPublic ? NPM_PUBLIC_REGISTRY_URL : publicUpstream,
      "publicUpstream",
    ),
  };
}

function parseEnvVarName(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const problem =
    typeof raw === "string" ? routeEnvVarNameProblem(raw) : "syntax";
  if (problem === "syntax") {
    fail(
      `${field} must be an env var name (letters, digits and _, not starting with a digit, at most 128 characters)`,
    );
  }
  if (problem === "reserved") {
    fail(`${field} is a reserved env var name; choose another`);
  }
  return raw as string;
}

/** The variables a route names, absent when it names none. */
function routeEnvVarFields(
  urlEnvVar: string | null | undefined,
  tokenEnvVar: string | null | undefined,
): { urlEnvVar?: string; tokenEnvVar?: string } {
  return {
    ...(urlEnvVar ? { urlEnvVar } : {}),
    ...(tokenEnvVar ? { tokenEnvVar } : {}),
  };
}

function parseRouteEnvVars(
  kind: CredentialRouteKind,
  input: Record<string, unknown>,
): { urlEnvVar?: string; tokenEnvVar?: string } {
  const urlEnvVar = parseEnvVarName(input.urlEnvVar, "urlEnvVar");
  const tokenEnvVar = parseEnvVarName(input.tokenEnvVar, "tokenEnvVar");
  if (kind !== "http" && (urlEnvVar || tokenEnvVar)) {
    fail("urlEnvVar and tokenEnvVar are only allowed for http routes");
  }
  if (tokenEnvVar && !urlEnvVar) fail("tokenEnvVar needs urlEnvVar");
  if (tokenEnvVar && tokenEnvVar === urlEnvVar) {
    fail("urlEnvVar and tokenEnvVar must differ");
  }
  return routeEnvVarFields(urlEnvVar, tokenEnvVar);
}

/**
 * Validates a full (create-shaped) route definition; throws 422. Unknown
 * fields are rejected by name.
 */
export function validateCredentialRouteInput(
  input: unknown,
  opts: ValidateCredentialRouteOptions = {},
): ValidatedCredentialRoute {
  if (!isPlainObject(input)) return fail("body must be an object");
  rejectUnknownFields(input, INPUT_FIELDS);
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!NAME_RE.test(name)) {
    fail(
      "name must be 1-64 letters, digits, '-' or '_' and start with a letter or digit",
    );
  }
  const kind = input.kind;
  if (!(CREDENTIAL_ROUTE_KINDS as readonly unknown[]).includes(kind)) {
    fail("kind must be http, git, gh or npm");
  }
  const routeKind = kind as CredentialRouteKind;
  const upstream = validateUpstream(routeKind, input.upstream);
  const secretName =
    typeof input.credentialSource === "string" &&
    input.credentialSource.startsWith(SECRET_SOURCE_PREFIX)
      ? validateSecretName(
          input.credentialSource.slice(SECRET_SOURCE_PREFIX.length),
        )
      : undefined;
  if (secretName !== undefined && routeKind === "gh") {
    // The gh socket never sends a route's own credential.
    fail(
      "a secret credentialSource is only allowed for http, git and npm routes",
    );
  }
  const googleServiceAccount = parseGoogleServiceAccount(
    input.credentialSource,
    routeKind,
    upstream,
  );
  // Both name where the value comes from, and are served as a literal.
  const isReference =
    secretName !== undefined || googleServiceAccount !== undefined;
  const source: {
    kind: ValidatedCredentialRoute["sourceKind"];
    ref: string | null;
  } = isReference
    ? { kind: "literal", ref: null }
    : opts.keepLegacySource !== undefined &&
        input.credentialSource ===
          sourceString(LEGACY_SOURCE_KIND, opts.keepLegacySource)
      ? { kind: LEGACY_SOURCE_KIND, ref: opts.keepLegacySource }
      : parseCredentialSource(input.credentialSource, {
          allowPlatform: opts.allowPlatform,
        });
  if (source.kind === "github-app" && routeKind === "http") {
    fail("credentialSource github-app is only allowed for git and gh routes");
  }
  // A registry token is the route's own: a literal or a secret.
  if (routeKind === "npm" && source.kind !== "literal") {
    fail("npm routes take a literal or secret:NAME credentialSource");
  }
  const value = input.credentialValue;
  let literal: string | null = null;
  if (source.kind === "literal" && !isReference) {
    if (value === undefined || value === null) {
      if (!opts.keepLiteral) {
        fail("credentialValue is required for a literal credentialSource");
      }
    } else if (typeof value !== "string" || value === "") {
      fail("credentialValue must be a non-empty string");
    } else if (value.length > LITERAL_MAX) {
      fail(`credentialValue must be at most ${LITERAL_MAX} characters`);
    } else {
      literal = value;
    }
  } else if (value !== undefined) {
    fail("credentialValue is only allowed for a literal credentialSource");
  }
  const enabled = input.enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    fail("enabled must be a boolean");
  }
  const policy = parseCredentialRoutePolicy(input.policy);
  return {
    name,
    kind: routeKind,
    upstream,
    sourceKind: source.kind,
    sourceRef: source.ref,
    literal,
    policy,
    ...parseNpmFields(routeKind, input, policy),
    enabled: enabled ?? true,
    ...parseRouteEnvVars(routeKind, input),
    ...(secretName !== undefined ? { secretName } : {}),
    ...(googleServiceAccount !== undefined ? { googleServiceAccount } : {}),
  };
}

// ─── Serializers ──────────────────────────────────────────────────────────────

function sourceString(kind: string, ref: string | null): string {
  return kind === "platform" ||
    kind === "secret" ||
    kind === GOOGLE_SOURCE_KIND ||
    kind === LEGACY_SOURCE_KIND
    ? `${kind}:${ref ?? ""}`
    : kind;
}

/** What decides where a route's referenced secret is sent. */
export interface RouteSecretDestination {
  kind: string;
  upstream: string;
  policy: CredentialRoutePolicy;
  secretName: string | null;
  /** `npm` routes: which packages the secret is sent for. */
  scopes?: readonly string[] | null;
}

/** What an approval of a route's secret reference covers. */
export function routeSecretFingerprint(
  accountId: string,
  route: RouteSecretDestination,
): string {
  const { methods, paths, rules } = route.policy;
  return secretDestinationFingerprint([
    "route",
    accountId,
    route.kind,
    route.upstream,
    methods,
    paths,
    (rules ?? []).map((r) => [r.method, r.path]),
    route.secretName,
    // Appended for npm only, so other kinds' recorded approvals still match.
    ...(route.kind === "npm" ? [route.scopes ?? []] : []),
  ]);
}

/** The npm columns of a row, absent on other kinds. */
function npmFields(row: {
  kind: string;
  scopes?: string[] | null;
  publicUpstream?: string | null;
}): { scopes?: string[]; publicUpstream?: string } {
  if (row.kind !== "npm") return {};
  return {
    scopes: [...(row.scopes ?? [])],
    publicUpstream: row.publicUpstream ?? NPM_PUBLIC_REGISTRY_URL,
  };
}

/** The row's recorded approval matches its current destination. */
function routeSecretApproved(
  accountId: string | null,
  row: AgentCredentialRouteRow,
): boolean {
  return (
    accountId !== null &&
    row.secretApproval ===
      routeSecretFingerprint(accountId, {
        kind: row.kind,
        upstream: row.upstream,
        policy: storedPolicy(row.policy),
        secretName: row.sourceRef,
        scopes: row.scopes,
      })
  );
}

/** The stored source columns of a validated route. */
function sourceColumns(v: ValidatedCredentialRoute): {
  sourceKind: string;
  sourceRef: string | null;
} {
  if (v.googleServiceAccount !== undefined) {
    return {
      sourceKind: GOOGLE_SOURCE_KIND,
      sourceRef: v.googleServiceAccount,
    };
  }
  return v.secretName === undefined
    ? { sourceKind: v.sourceKind, sourceRef: v.sourceRef }
    : { sourceKind: "secret", sourceRef: v.secretName };
}

/** The policy as the JSON column value. */
function policyJson(p: CredentialRoutePolicy): Prisma.InputJsonObject {
  return {
    methods: [...p.methods],
    paths: [...p.paths],
    ...(p.rules ? { rules: p.rules.map((r) => ({ ...r })) } : {}),
  };
}

function storedPolicy(raw: unknown): CredentialRoutePolicy {
  const p = isPlainObject(raw) ? raw : {};
  return {
    methods: Array.isArray(p.methods) ? (p.methods as string[]) : [],
    paths: Array.isArray(p.paths) ? (p.paths as string[]) : [],
    ...(Array.isArray(p.rules)
      ? { rules: p.rules as CredentialRouteRule[] }
      : {}),
  };
}

/** Row to read view. Drops the ciphertext. */
export function toAgentCredentialRouteView(
  row: AgentCredentialRouteRow,
): AgentCredentialRouteView {
  return {
    id: row.id,
    agentId: row.agentId,
    name: row.name,
    kind: row.kind as CredentialRouteKind,
    upstream: row.upstream,
    credentialSource: sourceString(row.sourceKind, row.sourceRef),
    hasLiteral: row.literalEncrypted !== null,
    policy: storedPolicy(row.policy),
    enabled: row.enabled,
    ...routeEnvVarFields(row.urlEnvVar, row.tokenEnvVar),
    ...npmFields(row),
    source: row.source === "template" ? "template" : "custom",
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Admin read serializer: declared fields only; a literal is masked. */
export function serializeAgentCredentialRoute(
  view: AgentCredentialRouteView,
): AgentCredentialRouteWire {
  return {
    id: view.id,
    agentId: view.agentId,
    name: view.name,
    kind: view.kind,
    upstream: view.upstream,
    credentialSource: view.credentialSource,
    credentialValue:
      view.credentialSource === "literal" ? MASKED_CREDENTIAL : null,
    policy: view.policy,
    enabled: view.enabled,
    ...routeEnvVarFields(view.urlEnvVar, view.tokenEnvVar),
    ...npmFields(view),
    // Generated platform routes have no stored row and no source.
    ...(view.source ? { source: view.source } : {}),
    createdAt: view.createdAt.toISOString(),
    updatedAt: view.updatedAt.toISOString(),
  };
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "P2002"
  );
}

// ─── Service ──────────────────────────────────────────────────────────────────

export class AgentCredentialRouteService {
  constructor(
    private prisma: PrismaClient,
    private crypto: TokenCrypto,
    private clock: Clock = SystemClock(),
    private envs?: CredentialRouteEnvLookup,
    private platform?: AgentCredentialRoutePlatformOptions,
    private runtimeCredentials?: Pick<AgentRuntimeCredentialService, "resolve">,
    /** Absent: `secret:NAME` routes are stored but resolve to no value. */
    private secrets?: ReferencedSecretStore,
    /** Absent: no route may name a Google service account. */
    private googleTokens?: GoogleServiceAccountTokens,
  ) {}

  /** Whether any Google service account may be named (for the admin UI). */
  get googleServiceAccountsEnabled(): boolean {
    return this.googleTokens?.enabled === true;
  }

  /** Whether a route may name `email` now. */
  isGoogleServiceAccountAllowed(email: string): boolean {
    return this.googleTokens?.isAllowed(email) === true;
  }

  private assertSourceAllowed(v: ValidatedCredentialRoute): void {
    if (v.googleServiceAccount === undefined) return;
    assertGoogleServiceAccountAllowed(
      this.googleTokens,
      v.name,
      v.googleServiceAccount,
    );
  }

  /** The agent's repos and marketplace sources, for the git group. */
  private async gitRouteOptions(
    agentId: string,
    repos: string[],
  ): Promise<PlatformGitRouteOptions> {
    // Marketplace repos are fetch-only; read now so a change shows on the next read.
    const marketplaces = await this.prisma.agentMarketplace.findMany({
      where: { agentId, enabled: true },
      select: { source: true },
    });
    return {
      repos,
      marketplaceSources: marketplaces.map((m) => m.source),
    };
  }

  /**
   * The generated routes of the agent's switched-on groups, as read views.
   * Without platform URLs the `api` group generates nothing, while the
   * `git` and `gh` groups (fixed upstreams) are still generated. A route whose
   * definition does not validate (e.g. a malformed URL) is left out.
   */
  private async platformViews(
    agentId: string,
  ): Promise<AgentCredentialRouteView[]> {
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { repos: true, createdAt: true },
    });
    if (!agent) return [];
    const views: AgentCredentialRouteView[] = [];
    // The git group is built from the agent's repo list, read now so a list change shows on the next read.
    const git = await this.gitRouteOptions(agentId, agent.repos ?? []);
    for (const group of PLATFORM_CREDENTIAL_ROUTE_GROUPS) {
      const inputs = generatePlatformCredentialRoutes({
        agentId,
        groups: [group],
        urls: this.platform?.urls ?? {},
        git,
      });
      for (const input of inputs) {
        if (views.some((v) => v.name === input.name)) continue;
        let v: ValidatedCredentialRoute;
        try {
          v = validateCredentialRouteInput(input, { allowPlatform: true });
        } catch {
          continue;
        }
        views.push({
          id: `${PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX}${v.name}`,
          agentId,
          name: v.name,
          kind: v.kind,
          // As configured (not URL-normalized): it must equal the pod's value.
          upstream: input.upstream,
          credentialSource: sourceString(v.sourceKind, v.sourceRef),
          hasLiteral: false,
          policy: v.policy,
          enabled: true,
          createdAt: agent.createdAt,
          updatedAt: agent.createdAt,
        });
      }
    }
    return views;
  }

  /** Stored views plus generated ones; a generated route wins a name clash. */
  private merge(
    stored: AgentCredentialRouteView[],
    generated: AgentCredentialRouteView[],
  ): AgentCredentialRouteView[] {
    if (generated.length === 0) return stored;
    const names = new Set(generated.map((g) => g.name));
    return [...stored.filter((r) => !names.has(r.name)), ...generated].sort(
      (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
  }

  /**
   * 409 when another enabled route of the agent already sets one of these
   * variables. Template rows are written without this check; the runtime then
   * gives a name to the first route by name (lib/child-env).
   */
  private async assertEnvVarsFree(
    agentId: string,
    route: ValidatedCredentialRoute,
    ownId?: string,
  ): Promise<void> {
    const names = [route.urlEnvVar, route.tokenEnvVar].filter(
      (n): n is string => n !== undefined,
    );
    if (!route.enabled || names.length === 0) return;
    const other = await this.prisma.agentCredentialRoute.findFirst({
      where: {
        agentId,
        enabled: true,
        ...(ownId ? { id: { not: ownId } } : {}),
        OR: [{ urlEnvVar: { in: names } }, { tokenEnvVar: { in: names } }],
      },
      select: { name: true },
    });
    if (other) {
      throw new ConflictError(
        `credential route ${other.name} already sets one of these env variables`,
      );
    }
  }

  /**
   * Runs `write` for a change that would give the agent another enabled npm
   * route: 409 when it has one. npm can swap only one private registry host
   * in a lockfile, so one is the limit. The agent row lock serializes this
   * with other such writes and with the template reconcile.
   */
  private async writeNpmRoute<T>(
    agentId: string,
    ownId: string | undefined,
    write: (db: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Agent" WHERE "id" = ${agentId} FOR UPDATE`;
      const other = await tx.agentCredentialRoute.findFirst({
        where: {
          agentId,
          kind: "npm",
          enabled: true,
          ...(ownId ? { id: { not: ownId } } : {}),
        },
        select: { name: true },
      });
      if (other) {
        throw new ConflictError(
          `agent already has an npm credential route (${other.name}); an agent can have only one, because npm can redirect only one private registry. Add the scope to that route, or delete or disable it first`,
        );
      }
      return write(tx);
    });
  }

  /**
   * Create a route. 409 when the agent already has this name, 403 when `scope`
   * may not point it at the shared secret it names, 422 for a literal.
   */
  async create(
    agentId: string,
    input: CreateAgentCredentialRouteInput,
    scope: SecretReferenceScope = NO_ACCOUNT_SECRET_SCOPE,
  ): Promise<AgentCredentialRouteView> {
    const v = validateCredentialRouteInput(input);
    if (v.literal !== null) {
      refuseNewLiteralCredential(v.name, "/agents/{id}/secret-moves");
    }
    this.assertSourceAllowed(v);
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { id: true, accountId: true },
    });
    if (!agent) fail("agent not found");
    const secretApproval =
      v.secretName === undefined
        ? null
        : await decideSecretApproval({
            agentId,
            names: [v.secretName],
            fingerprint: routeSecretFingerprint(agent.accountId, {
              ...v,
              secretName: v.secretName,
            }),
            previous: null,
            referenceSet: true,
            scope,
            store: this.secrets,
          });
    await this.assertEnvVarsFree(agentId, v);
    const now = this.clock.now();
    const insert = (db: Prisma.TransactionClient) =>
      db.agentCredentialRoute.create({
        data: {
          agentId,
          name: v.name,
          kind: v.kind,
          upstream: v.upstream,
          ...sourceColumns(v),
          secretApproval,
          literalEncrypted: null,
          policy: policyJson(v.policy),
          enabled: v.enabled,
          urlEnvVar: v.urlEnvVar ?? null,
          tokenEnvVar: v.tokenEnvVar ?? null,
          scopes: v.scopes ?? [],
          publicUpstream: v.publicUpstream ?? null,
          createdAt: now,
          updatedAt: now,
        },
      });
    try {
      const row =
        v.kind === "npm" && v.enabled
          ? await this.writeNpmRoute(agentId, undefined, insert)
          : await insert(this.prisma);
      return toAgentCredentialRouteView(row);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError(
          `agent already has a credential route named ${v.name}; update it instead`,
        );
      }
      throw err;
    }
  }

  /** All of the agent's routes (stored and generated), by name. Masked. */
  async list(agentId: string): Promise<AgentCredentialRouteView[]> {
    const rows = await this.prisma.agentCredentialRoute.findMany({
      where: { agentId },
      orderBy: { name: "asc" },
    });
    return this.merge(
      rows.map(toAgentCredentialRouteView),
      await this.platformViews(agentId),
    );
  }

  /**
   * Partial update. 404 when the route does not exist for this agent, 403 when
   * `scope` may not send a shared secret where the result would. A stored
   * literal is kept when `credentialValue` is omitted or the mask "***"; a new
   * value, or a switch to `literal`, is a 422.
   */
  async update(
    agentId: string,
    id: string,
    input: UpdateAgentCredentialRouteInput,
    scope: SecretReferenceScope = NO_ACCOUNT_SECRET_SCOPE,
  ): Promise<AgentCredentialRouteView> {
    if (!isPlainObject(input)) fail("body must be an object");
    rejectUnknownFields(input, INPUT_FIELDS);
    const existing = await this.prisma.agentCredentialRoute.findFirst({
      where: { id, agentId },
    });
    if (!existing) throw new NotFoundError("credential route not found");
    const sourceChanged =
      input.credentialSource !== undefined &&
      input.credentialSource !==
        sourceString(existing.sourceKind, existing.sourceRef);
    const servesLiteral =
      existing.sourceKind === "literal" && existing.literalEncrypted !== null;
    const keepsMasked =
      servesLiteral &&
      !sourceChanged &&
      input.credentialValue === MASKED_CREDENTIAL;
    // The npm fields carry over only while the route stays an npm route.
    const staysNpm = (input.kind ?? existing.kind) === "npm";
    const wasNpm = existing.kind === "npm";
    const scopes =
      input.scopes ?? (staysNpm && wasNpm ? existing.scopes : undefined);
    const publicUpstream =
      input.publicUpstream === undefined && staysNpm && wasNpm
        ? existing.publicUpstream
        : input.publicUpstream;
    // Re-validate the merged definition so a kind/source switch stays consistent.
    const merged = validateCredentialRouteInput(
      {
        name: input.name ?? existing.name,
        kind: input.kind ?? existing.kind,
        upstream: input.upstream ?? existing.upstream,
        credentialSource:
          input.credentialSource ??
          sourceString(existing.sourceKind, existing.sourceRef),
        ...(input.credentialValue !== undefined && !keepsMasked
          ? { credentialValue: input.credentialValue }
          : {}),
        policy: input.policy ?? storedPolicy(existing.policy),
        enabled: input.enabled ?? existing.enabled,
        // Omitted keeps the stored name; null or "" clears it.
        urlEnvVar:
          input.urlEnvVar === undefined ? existing.urlEnvVar : input.urlEnvVar,
        tokenEnvVar:
          input.tokenEnvVar === undefined
            ? existing.tokenEnvVar
            : input.tokenEnvVar,
        ...(scopes === undefined ? {} : { scopes }),
        ...(publicUpstream === undefined ? {} : { publicUpstream }),
      },
      {
        keepLiteral:
          existing.literalEncrypted !== null &&
          !(sourceChanged && input.credentialSource !== "literal"),
        ...(existing.sourceKind === LEGACY_SOURCE_KIND &&
        existing.sourceRef !== null
          ? { keepLegacySource: existing.sourceRef }
          : {}),
      },
    );
    if (
      merged.literal !== null ||
      (sourceChanged && input.credentialSource === "literal")
    ) {
      refuseNewLiteralCredential(merged.name, "/agents/{id}/secret-moves");
    }
    this.assertSourceAllowed(merged);
    // Only a change that claims a name is checked, so a clash a template
    // wrote does not block unrelated edits.
    if (
      !existing.enabled ||
      (merged.urlEnvVar ?? null) !== (existing.urlEnvVar ?? null) ||
      (merged.tokenEnvVar ?? null) !== (existing.tokenEnvVar ?? null)
    ) {
      await this.assertEnvVarsFree(agentId, merged, id);
    }
    let secretApproval: string | null = null;
    if (merged.secretName !== undefined) {
      const { accountId } = await this.prisma.agent.findUniqueOrThrow({
        where: { id: agentId },
        select: { accountId: true },
      });
      secretApproval = await decideSecretApproval({
        agentId,
        names: [merged.secretName],
        fingerprint: routeSecretFingerprint(accountId, {
          ...merged,
          secretName: merged.secretName,
        }),
        previous: {
          approval: existing.secretApproval,
          fingerprint: routeSecretFingerprint(accountId, {
            kind: existing.kind,
            upstream: existing.upstream,
            policy: storedPolicy(existing.policy),
            secretName:
              existing.sourceKind === "secret" ? existing.sourceRef : null,
            scopes: existing.scopes,
          }),
        },
        referenceSet: input.credentialSource !== undefined,
        scope,
        store: this.secrets,
      });
    }
    const data: Record<string, unknown> = {
      name: merged.name,
      kind: merged.kind,
      upstream: merged.upstream,
      ...sourceColumns(merged),
      secretApproval,
      policy: policyJson(merged.policy),
      enabled: merged.enabled,
      urlEnvVar: merged.urlEnvVar ?? null,
      tokenEnvVar: merged.tokenEnvVar ?? null,
      scopes: merged.scopes ?? [],
      publicUpstream: merged.publicUpstream ?? null,
      // CFGUX-10.5: an edit takes ownership; the template reconcile never
      // touches a custom row again.
      source: "custom",
      updatedAt: this.clock.now(),
    };
    // A literal parked by a move to a secret (secret-moves.ts) survives edits
    // that leave the source and destination as they are, so it can be restored.
    const keepParked =
      merged.secretName !== undefined &&
      !sourceChanged &&
      merged.kind === existing.kind &&
      merged.upstream === existing.upstream;
    if (keepParked) {
      // literalEncrypted is left as stored.
    } else if (
      merged.sourceKind !== "literal" ||
      merged.secretName !== undefined ||
      merged.googleServiceAccount !== undefined
    ) {
      data.literalEncrypted = null;
    }
    const apply = (db: Prisma.TransactionClient) =>
      db.agentCredentialRoute.updateMany({ where: { id, agentId }, data });
    // Checked on every write that leaves it enabled: `existing` was read
    // outside the lock.
    const claimsNpm = merged.kind === "npm" && merged.enabled;
    try {
      const result = claimsNpm
        ? await this.writeNpmRoute(agentId, id, apply)
        : await apply(this.prisma);
      if (result.count === 0) {
        throw new NotFoundError("credential route not found");
      }
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError(
          `agent already has a credential route named ${merged.name}`,
        );
      }
      throw err;
    }
    const row = await this.prisma.agentCredentialRoute.findFirst({
      where: { id, agentId },
    });
    if (!row) throw new NotFoundError("credential route not found");
    return toAgentCredentialRouteView(row);
  }

  /**
   * Delete one route. Returns false when it did not exist for this agent.
   * CFGUX-10.5: a template-sourced route becomes a disabled custom tombstone
   * instead (literal cleared), so the template reconcile does not add it back.
   */
  async delete(agentId: string, id: string): Promise<boolean> {
    const tombstoned = await this.prisma.agentCredentialRoute.updateMany({
      where: { id, agentId, source: "template" },
      data: {
        enabled: false,
        source: "custom",
        literalEncrypted: null,
        updatedAt: this.clock.now(),
      },
    });
    if (tombstoned.count > 0) return true;
    const result = await this.prisma.agentCredentialRoute.deleteMany({
      where: { id, agentId },
    });
    return result.count > 0;
  }

  /**
   * The agent's enabled routes with decrypted credentials, for the
   * runtime-only resolved endpoint. Throws a generic 500 (no ciphertext, no
   * values) when a row cannot be decrypted.
   */
  async listResolved(agentId: string): Promise<AgentCredentialRouteResolved[]> {
    const rows = await this.prisma.agentCredentialRoute.findMany({
      where: { agentId, enabled: true },
      orderBy: { name: "asc" },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const views = this.merge(
      rows.map(toAgentCredentialRouteView),
      await this.platformViews(agentId),
    );
    const referenceValues = new Map([
      ...(await this.secretRouteValues(agentId, rows)),
      ...(await this.googleRouteValues(rows)),
    ]);
    try {
      return await Promise.all(
        views.map(async (view) => ({
          id: view.id,
          name: view.name,
          kind: view.kind,
          upstream: view.upstream,
          policy: view.policy,
          ...npmFields(view),
          // A reference is served as a literal, which every runtime knows.
          credential: referenceValues.has(view.id)
            ? { source: "literal", value: referenceValues.get(view.id) ?? null }
            : {
                source: view.credentialSource,
                value: await this.resolveValue(agentId, view, byId),
              },
        })),
      );
    } catch (err) {
      if (err instanceof SecretDecryptError) {
        failSecretRead(
          err,
          "AgentCredentialRoute",
          agentId,
          "failed to resolve credential routes",
        );
      }
      throw new ApiError(500, "failed to resolve credential routes");
    }
  }

  /**
   * The value of each `secret:NAME` row by route id, null when it has none for
   * this route. Empty, with no lookup, when no row references a secret.
   */
  private async secretRouteValues(
    agentId: string,
    rows: readonly AgentCredentialRouteRow[],
  ): Promise<Map<string, string | null>> {
    const refs = rows.filter((r) => r.sourceKind === "secret");
    if (refs.length === 0) return new Map();
    const secrets = await loadReferencedSecrets(
      this.secrets,
      agentId,
      refs.map((r) => r.sourceRef ?? ""),
    );
    const accountId = await this.accountIdOf(agentId);
    return new Map(
      refs.map((row) => [
        row.id,
        headerSecretValue(
          secrets.get(row.sourceRef ?? ""),
          routeSecretApproved(accountId, row),
        ),
      ]),
    );
  }

  /**
   * The access token of each Google service account row by route id, null when
   * there is none: the account left the allowlist, the row does not point at a
   * Google API, or Google refused. One failing route never fails the others.
   */
  private async googleRouteValues(
    rows: readonly AgentCredentialRouteRow[],
  ): Promise<Map<string, string | null>> {
    const refs = rows.filter((r) => r.sourceKind === GOOGLE_SOURCE_KIND);
    return new Map(
      await Promise.all(
        refs.map(
          async (row) => [row.id, await this.googleRouteValue(row)] as const,
        ),
      ),
    );
  }

  private async googleRouteValue(
    row: AgentCredentialRouteRow,
  ): Promise<string | null> {
    const email = row.sourceRef ?? "";
    if (
      !this.googleTokens?.isAllowed(email) ||
      row.kind !== "http" ||
      !isGoogleApisUpstream(row.upstream)
    ) {
      return null;
    }
    try {
      return await this.googleTokens.getAccessToken(email);
    } catch (err) {
      // Already logged where it failed.
      if (err instanceof GoogleServiceAccountTokenError) return null;
      throw new ApiError(500, "failed to resolve credential routes");
    }
  }

  /**
   * The ids of the agent's `secret:NAME` routes whose secret would be sent:
   * the agent receives a secret of that name, and a shared account secret has
   * an approval for this destination. Reads names only, never a value.
   */
  async secretRouteAvailability(agentId: string): Promise<Set<string>> {
    const refs = await this.prisma.agentCredentialRoute.findMany({
      where: { agentId, sourceKind: "secret" },
    });
    if (refs.length === 0 || !this.secrets) return new Set();
    const effective = new Map(
      (await this.secrets.listEffectiveSecrets(agentId)).map((s) => [
        s.name,
        s,
      ]),
    );
    const accountId = await this.accountIdOf(agentId);
    return new Set(
      refs
        .filter((row) => {
          const secret = effective.get(row.sourceRef ?? "");
          if (!secret) return false;
          return (
            secret.source === "agent" || routeSecretApproved(accountId, row)
          );
        })
        .map((row) => row.id),
    );
  }

  private async accountIdOf(agentId: string): Promise<string | null> {
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { accountId: true },
    });
    return agent?.accountId ?? null;
  }

  /** A stored route reads its row; a generated one its (validated) source. */
  private async resolveValue(
    agentId: string,
    view: AgentCredentialRouteView,
    rows: ReadonlyMap<string, AgentCredentialRouteRow>,
  ): Promise<string | null> {
    const row = rows.get(view.id);
    const source = row
      ? { kind: row.sourceKind, ref: row.sourceRef }
      : parseCredentialSource(view.credentialSource, { allowPlatform: true });
    if (source.kind === "literal") {
      return row?.literalEncrypted
        ? this.crypto.decrypt(row.literalEncrypted)
        : null;
    }
    if (source.kind === "platform" && source.ref && this.envs) {
      const platform = platformCredentialSource(source.ref);
      if (!platform) return null;
      return this.recordOrBundle(
        agentId,
        platformRecordName(platform),
        platform.tokenVar,
      );
    }
    return null;
  }

  /**
   * A name held in the runtime credential record resolves from the record
   * only (a bundle value under it is ignored); any other source reads the env
   * bundle value of `envKey`.
   */
  private async recordOrBundle(
    agentId: string,
    recordName: string | null,
    envKey: string,
  ): Promise<string | null> {
    if (recordName) {
      const record = await resolveRuntimeCredentialsOrEmpty(
        this.runtimeCredentials,
        agentId,
      );
      return record[recordName] || null;
    }
    return this.envs ? this.envs.getValue(agentId, envKey) : null;
  }
}
