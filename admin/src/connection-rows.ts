/**
 * admin/src/connection-rows.ts
 * What each row of the agent's Connections tab says: delivery, source, status,
 * who can read the credential and where it comes from, plus the secrets tied
 * to no connection and the Overview's needs-setup list. Pure functions over
 * names and flags; no value ever reaches this module.
 */

import {
  googleServiceAccountOf,
  PLATFORM_SOURCE_PREFIX,
  RECORD_ONLY_CREDENTIAL_NAMES,
} from "@app-vitals/agent-lib/credential-source";
import { mcpNeedsAuthorization } from "./admin-ui-agent-configured.ts";
import type { McpSecretHeaderRef } from "./agent-mcp-server-contract.ts";
import { SECRET_SOURCE_PREFIX } from "./secret-references.ts";
import type { EffectiveSecret, SecretDelivery } from "./secret-store.ts";

/** How the credential reaches its use. */
export type ConnectionDelivery =
  | "broker"
  | "exposed"
  | "proxy"
  | "platform"
  | "undelivered"
  | "none";

/** Which layer the row comes from. */
export type ConnectionSource = "default" | "template" | "agent";

export type ConnectionState = "ready" | "needs-setup" | "off";

/** One secret a connection references. */
export interface RowSecret {
  name: string;
  /** The agent's own, a shared account secret, or none under that name. */
  owner: "agent" | "account" | "missing";
  /** MCP servers: the header it is sent as. */
  header?: string;
}

export interface ConnectionAccess {
  delivery: ConnectionDelivery;
  source: ConnectionSource;
  state: ConnectionState;
  status: string;
  /** Who can read the value. */
  reader: string;
  /** Where the value comes from. */
  origin: string;
  secrets: readonly RowSecret[];
}

export const DELIVERY_LABELS: Readonly<Record<ConnectionDelivery, string>> = {
  broker: "Credential broker",
  exposed: "Exposed to the agent",
  proxy: "MCP proxy",
  platform: "Platform",
  undelivered: "Not delivered",
  none: "No credential",
};

export const SOURCE_LABELS: Readonly<Record<ConnectionSource, string>> = {
  default: "Default",
  template: "Template",
  agent: "Agent",
};

const READERS: Readonly<Record<ConnectionDelivery, string>> = {
  broker:
    "Credential broker only. The agent gets a placeholder, not the value.",
  exposed: "The agent can read it: the value is in its environment.",
  proxy: "MCP proxy only. The agent gets tool results, not the credential.",
  platform: "Platform runtime only. The agent does not read it.",
  undelivered:
    "Not readable by the agent: the platform never passes a secret of this name to it.",
  none: "Nothing to read.",
};

const NEEDS_OWNER =
  "Waiting for the account owner to approve sending the shared secret here";

const noValue = (name: string): string => `Secret ${name} has no value`;

/**
 * Whether the secret's value reaches the agent's environment. A record-only
 * name never does, whatever its delivery: composeBundleEnv drops it. Nor does
 * a name in `withheld`.
 */
function reachesAgent(
  s: EffectiveSecret | undefined,
  withheld?: ReadonlySet<string>,
): boolean {
  return (
    s?.delivery === "exposed" &&
    !RECORD_ONLY_CREDENTIAL_NAMES.includes(s.name) &&
    !withheld?.has(s.name)
  );
}

function rowSecret(
  name: string,
  secrets: ReadonlyMap<string, EffectiveSecret>,
): RowSecret {
  const s = secrets.get(name);
  return { name, owner: s ? s.source : "missing" };
}

function secretOrigin(s: EffectiveSecret): string {
  if (s.source === "agent") return `Agent secret ${s.name}`;
  const how =
    s.via === "template" ? "from the template" : "attached to this agent";
  return `Shared account secret ${s.name}, ${how}`;
}

export interface RouteAccessInput {
  credentialSource: string;
  /** A platform route generated from code. */
  generated: boolean;
  source?: "template" | "custom";
  /** A credential would be sent. */
  available: boolean;
  enabled?: boolean;
  urlEnvVar?: string;
  tokenEnvVar?: string;
  /** The agent's effective secrets by name. */
  secrets: ReadonlyMap<string, EffectiveSecret>;
  /** Names of the agent's env vars. */
  envKeys: ReadonlySet<string>;
  /** Names whose value the agent never receives, even when exposed. */
  unreadableNames?: ReadonlySet<string>;
}

/** An older route's own value still works, but no form or API takes a new one. */
const STORED_ON_ROUTE =
  "the credential is stored on this route and should be moved to a secret";

function routeSource(input: RouteAccessInput): ConnectionSource {
  if (input.generated) return "default";
  return input.source === "template" ? "template" : "agent";
}

export function routeAccess(input: RouteAccessInput): ConnectionAccess {
  const cs = input.credentialSource;
  const name = cs.startsWith(SECRET_SOURCE_PREFIX)
    ? cs.slice(SECRET_SOURCE_PREFIX.length)
    : null;
  const google = googleServiceAccountOf(cs);
  const secret = name === null ? undefined : input.secrets.get(name);
  const delivery: ConnectionDelivery = reachesAgent(
    secret,
    input.unreadableNames,
  )
    ? "exposed"
    : "broker";
  let origin: string;
  let missing = "No credential stored";
  if (name !== null) {
    origin = secret ? secretOrigin(secret) : `Secret ${name} (not set)`;
    missing = secret?.source === "account" ? NEEDS_OWNER : noValue(name);
  } else if (google !== null) {
    origin = `Google service account ${google}, short-lived read-only tokens`;
    missing = "The Google service account is not in the operator's allowlist";
  } else if (cs === "literal") {
    origin = "Stored on this route";
  } else if (cs === "github-app") {
    origin = "GitHub App or token";
    missing = "No GitHub App or token";
  } else {
    origin = `Platform-held credential ${
      cs.startsWith(PLATFORM_SOURCE_PREFIX)
        ? cs.slice(PLATFORM_SOURCE_PREFIX.length)
        : cs
    }`;
    missing = "The platform credential is not set";
  }
  const handSet = [input.urlEnvVar, input.tokenEnvVar].filter(
    (v): v is string => v !== undefined && input.envKeys.has(v),
  );
  const base = {
    delivery,
    source: routeSource(input),
    reader: READERS[delivery],
    origin,
    secrets: name === null ? [] : [rowSecret(name, input.secrets)],
  };
  if (input.enabled === false) {
    return { ...base, state: "off", status: "Disabled" };
  }
  if (!input.available) {
    return { ...base, state: "needs-setup", status: missing };
  }
  const notes = [
    ...(cs === "literal" ? [STORED_ON_ROUTE] : []),
    ...(handSet.length > 0
      ? [`${handSet.join(", ")} is set by hand and overrides the route`]
      : []),
  ];
  return { ...base, state: "ready", status: ["Ready", ...notes].join("; ") };
}

export interface McpAccessInput {
  transport: "stdio" | "http" | "builtin";
  enabled: boolean;
  source?: "template" | "custom";
  /** Names of the credentials stored on the server row. */
  credentialNames: readonly string[];
  secretHeaders?: Readonly<Record<string, McpSecretHeaderRef>>;
  oauthStatus?: "pending" | "connected" | "reconnect_needed" | null;
  authType?: "none" | "header" | "oauth" | null;
  oauthEnabled: boolean;
  secrets: ReadonlyMap<string, EffectiveSecret>;
  /** Shared secrets are approved for this server; absent reads as yes. */
  approved?: boolean;
  /** Names whose value the agent never receives, even when exposed. */
  unreadableNames?: ReadonlySet<string>;
}

export function mcpAccess(input: McpAccessInput): ConnectionAccess {
  const refs = Object.entries(input.secretHeaders ?? {}).map(
    ([header, ref]) => ({
      ...rowSecret(ref.secret, input.secrets),
      header,
    }),
  );
  const oauth = input.authType === "oauth" || !!input.oauthStatus;
  const exposed = refs.some((r) =>
    reachesAgent(input.secrets.get(r.name), input.unreadableNames),
  );
  let delivery: ConnectionDelivery = "proxy";
  if (input.transport === "builtin") delivery = "platform";
  else if (exposed) delivery = "exposed";
  else if (!oauth && refs.length === 0 && input.credentialNames.length === 0) {
    delivery = "none";
  }

  const origins = [
    ...refs.map((r) => {
      const s = input.secrets.get(r.name);
      return s ? secretOrigin(s) : `Secret ${r.name} (not set)`;
    }),
    ...(oauth ? ["OAuth sign-in"] : []),
    ...(input.credentialNames.length > 0 ? ["Stored on this server"] : []),
  ];
  const base = {
    delivery,
    source: (input.source === "template"
      ? "template"
      : "agent") as ConnectionSource,
    reader: READERS[delivery],
    origin:
      input.transport === "builtin"
        ? "Platform Slack connection"
        : origins.join("; ") || "No credential",
    secrets: refs,
  };
  if (!input.enabled) return { ...base, state: "off", status: "Disabled" };
  const needs = (status: string): ConnectionAccess => ({
    ...base,
    state: "needs-setup",
    status,
  });
  const unset = refs.find((r) => r.owner === "missing");
  if (unset) return needs(noValue(unset.name));
  if (refs.some((r) => r.owner === "account") && input.approved === false) {
    return needs(NEEDS_OWNER);
  }
  if (
    mcpNeedsAuthorization(
      { ...input, authType: input.authType ?? null },
      input.oauthEnabled,
    )
  ) {
    return needs("Not signed in");
  }
  return { ...base, state: "ready", status: "Ready" };
}

export interface GithubAccessInput {
  hasApp: boolean;
  /** A personal access token is in the runtime credential record. */
  hasPat: boolean;
}

export function githubAccess(input: GithubAccessInput): ConnectionAccess {
  const connected = input.hasApp || input.hasPat;
  const delivery: ConnectionDelivery = connected ? "broker" : "none";
  // The broker hides the credential only while it serves a GitHub route.
  const reader = connected
    ? "Credential broker: while it serves GitHub the agent gets a placeholder, not the value."
    : READERS.none;
  return {
    delivery,
    source: connected ? "agent" : "default",
    state: connected ? "ready" : "needs-setup",
    status: connected ? "Connected" : "Not connected",
    reader,
    origin: input.hasApp
      ? "GitHub App (tokens minted by the platform)"
      : input.hasPat
        ? "Personal access token stored for this agent"
        : "Not set",
    secrets: [],
  };
}

export interface SlackAccessInput {
  connected: boolean;
}

export function slackAccess(input: SlackAccessInput): ConnectionAccess {
  const delivery: ConnectionDelivery = input.connected ? "platform" : "none";
  return {
    delivery,
    source: input.connected ? "agent" : "default",
    state: input.connected ? "ready" : "needs-setup",
    status: input.connected ? "Connected" : "Not connected",
    reader: READERS[delivery],
    origin: input.connected
      ? "Slack app tokens stored for this agent"
      : "Not set",
    secrets: [],
  };
}

export interface StandaloneSecretsInput {
  effective: readonly EffectiveSecret[];
  /** Secret names a route or MCP server references. */
  referenced: ReadonlySet<string>;
  envKeys: ReadonlySet<string>;
  /** Names whose value the agent never receives, even when exposed. */
  unreadableNames?: ReadonlySet<string>;
}

/** A secret tied to no connection. */
export interface StandaloneSecret {
  name: string;
  owner: "agent" | "account";
  source: ConnectionSource;
  /** The stored choice, which the delivery button switches. */
  delivery: SecretDelivery;
  /** What happens in fact: an exposed name the agent never receives is not delivered. */
  effectiveDelivery: ConnectionDelivery;
  status: string;
  reader: string;
  origin: string;
  /** Set for a shared secret attached to this agent itself. */
  secretId?: string;
  attachmentId?: string;
}

export function standaloneSecrets(
  input: StandaloneSecretsInput,
): StandaloneSecret[] {
  return input.effective
    .filter((s) => !input.referenced.has(s.name))
    .map((s) => {
      const exposed = s.delivery === "exposed";
      const undelivered = exposed && !reachesAgent(s, input.unreadableNames);
      const direct = s.source === "account" && s.via === "agent";
      return {
        name: s.name,
        owner: s.source,
        source: s.via === "template" ? "template" : "agent",
        delivery: s.delivery,
        effectiveDelivery: undelivered ? "undelivered" : s.delivery,
        status: undelivered
          ? RECORD_ONLY_CREDENTIAL_NAMES.includes(s.name)
            ? "Not delivered: the platform reads this name only from its own credential store"
            : "Not delivered: the platform keeps this name out of the agent's session"
          : !exposed
            ? "Not used by a connection"
            : input.envKeys.has(s.name)
              ? "An env variable of the same name wins over it"
              : "Set in the agent's environment",
        reader: undelivered
          ? READERS.undelivered
          : exposed
            ? READERS.exposed
            : "Not readable by the agent; only the credential broker may use it.",
        origin:
          s.source === "agent" && s.overrides
            ? "Agent secret (overrides a shared secret of the same name)"
            : s.source === "agent"
              ? "Agent secret"
              : s.via === "template"
                ? "Shared account secret, from the template"
                : "Shared account secret, attached to this agent",
        ...(direct
          ? { secretId: s.secretId, attachmentId: s.attachmentId }
          : {}),
      } satisfies StandaloneSecret;
    });
}

export interface NeedsSetupConnection {
  label: string;
  href: string;
  access: ConnectionAccess;
}

export interface NeedsSetupInput {
  connections: readonly NeedsSetupConnection[];
  /** Required env vars nothing supplies (see unsuppliedEnv). */
  missingEnv: readonly string[];
  envHref: string;
  /** Missing model credentials: set on the sign-in card, not as env vars. */
  missingSignIn?: readonly string[];
  signInHref?: string;
}

export interface NeedsSetupItem {
  label: string;
  reason: string;
  href: string;
}

/**
 * The missing required env vars that no exposed secret supplies. An entry reads
 * "A or B" when any one will do. `withheld` names are stripped from the agent's
 * config, so a secret cannot supply them.
 */
export function unsuppliedEnv(
  missingEnv: readonly string[],
  secrets: readonly EffectiveSecret[],
  withheld?: ReadonlySet<string>,
): string[] {
  const supplied = new Set(
    secrets.filter((s) => reachesAgent(s, withheld)).map((s) => s.name),
  );
  return missingEnv.filter(
    (entry) => !entry.split(" or ").some((name) => supplied.has(name)),
  );
}

export function buildNeedsSetup(input: NeedsSetupInput): NeedsSetupItem[] {
  return [
    ...input.connections
      .filter((c) => c.access.state === "needs-setup")
      .map((c) => ({
        label: c.label,
        reason: c.access.status,
        href: c.href,
      })),
    ...input.missingEnv.map((name) => ({
      label: name,
      reason: "Required variable is not set",
      href: input.envHref,
    })),
    ...(input.missingSignIn ?? []).map((name) => ({
      label: name,
      reason: "Model sign-in has no working credential",
      href: input.signInHref ?? input.envHref,
    })),
  ];
}

/** Names suggested for a route; the operator confirms or edits them. */
export interface RouteNameSuggestion {
  urlEnvVar: string;
  tokenEnvVar: string;
  secretName: string;
}

export function suggestRouteNames(routeName: string): RouteNameSuggestion {
  const slug = routeName
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!slug) return { urlEnvVar: "", tokenEnvVar: "", secretName: "" };
  const base = /^[0-9]/.test(slug) ? `_${slug}` : slug;
  return {
    urlEnvVar: `${base}_URL`,
    tokenEnvVar: `${base}_TOKEN`,
    secretName: `${base}_TOKEN`,
  };
}
