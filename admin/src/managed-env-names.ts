/**
 * admin/src/managed-env-names.ts
 * The one home for "this name is managed elsewhere, so it is not a variable,
 * and this is where to set it": stored tokens, chat app values, model sign-in
 * values and the names the platform mints.
 *
 * Every operator- or caller-facing write of variables refuses these names (the
 * env routes, the console env editor, agent creation, templates).
 * AgentEnvService itself does not: platform flows that must write a variable
 * copy (the source-control connect flow, model sign-in, agent creation's
 * sign-in fields) go through it directly.
 *
 * The same check refuses a name one of the agent's enabled credential routes
 * sets (routeEnvNames): the runtime lets the variable win, so a new one would
 * silently bypass the route.
 *
 * A leftover variable stays deletable, and may be re-submitted unchanged so a
 * bulk replace or a re-saved set is still possible. It keeps its secret flag:
 * re-submitting one never makes a write-only value readable. Messages carry
 * names only, never a value.
 */

import { isServedCredentialSource } from "@app-vitals/agent-lib/credential-source";
import {
  GITHUB_PAT_RUNTIME_CREDENTIAL_NAMES,
  SLACK_RUNTIME_CREDENTIAL_NAMES,
  TASK_STORE_ADMIN_TOKEN_CREDENTIAL_NAMES,
  TOOLS_TOKEN_CREDENTIAL_NAMES,
  VOICE_RUNTIME_CREDENTIAL_NAMES,
} from "./agent-runtime-credentials.ts";
import { SLACK_APP_ENV_NAMES } from "./agent-slack-app.ts";
import { ANTHROPIC_CREDENTIAL_KEYS } from "./anthropic-credential-guard.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { MODEL_CREDENTIAL_ENV_NAMES } from "./model-sign-in.ts";
import { secretsEqual } from "./secrets-equal.ts";

/** How a secret value is shown by a read of the variables. */
const MASKED_VALUE: string = "***";

const RUNTIME_CREDENTIALS_API: string = "PUT /agents/{id}/runtime-credentials";

/** Names, and where their value is set instead. */
interface ManagedEnvGroup {
  names: readonly string[];
  whereToSet: string;
}

const GROUPS: readonly ManagedEnvGroup[] = [
  {
    names: SLACK_RUNTIME_CREDENTIAL_NAMES,
    whereToSet: `Set it on the Connections tab (Slack card) or with ${RUNTIME_CREDENTIALS_API}.`,
  },
  {
    names: VOICE_RUNTIME_CREDENTIAL_NAMES,
    whereToSet: `Set it on the Connections tab (Voice card) or with ${RUNTIME_CREDENTIALS_API}.`,
  },
  {
    names: GITHUB_PAT_RUNTIME_CREDENTIAL_NAMES,
    whereToSet: `Set it on the Connections tab (GitHub card) or with ${RUNTIME_CREDENTIALS_API}.`,
  },
  {
    names: TASK_STORE_ADMIN_TOKEN_CREDENTIAL_NAMES,
    whereToSet: `Set it with ${RUNTIME_CREDENTIALS_API}.`,
  },
  {
    names: [...TOOLS_TOKEN_CREDENTIAL_NAMES, "SHIPWRIGHT_AGENT_API_KEY"],
    whereToSet: "The platform sets it itself: there is nothing to set.",
  },
  {
    names: SLACK_APP_ENV_NAMES,
    whereToSet:
      "Set it on the agent page under Sync Manifest, Slack app details.",
  },
  {
    names: MODEL_CREDENTIAL_ENV_NAMES,
    whereToSet:
      "Set it with Model sign-in (on the Connections tab, or the template setting) or PUT /agents/{id}/model-sign-in.",
  },
];

const WHERE: ReadonlyMap<string, string> = new Map(
  GROUPS.flatMap((g) => g.names.map((name) => [name, g.whereToSet] as const)),
);

/** Every name that is managed elsewhere. */
export const MANAGED_ENV_NAMES: readonly string[] = [...WHERE.keys()];

/** Where `name` is set instead of as a variable; null for a variable. */
export function whereToSetManagedName(name: string): string | null {
  return WHERE.get(name) ?? null;
}

/** How the env write routes describe the refusal in the OpenAPI spec. */
export const MANAGED_ENV_NAMES_DESCRIPTION: string = `Names managed elsewhere (${MANAGED_ENV_NAMES.map((n) => `\`${n}\``).join(", ")}) are refused with 422, saying where to set them, and nothing is written. A leftover variable of such a name may be re-submitted unchanged (a secret one as \`***\`, and it stays secret); deleting it, including by omitting it from a bulk replace, removes only the variable. The same goes for a name an enabled credential route of the agent sets (its \`urlEnvVar\` or \`tokenEnvVar\`).`;

/** The refusal of `names`, grouped by where they are set. */
export function managedEnvNamesMessage(names: readonly string[]): string {
  const byPlace = new Map<string, string[]>();
  for (const name of names) {
    const where = whereToSetManagedName(name);
    if (where) byPlace.set(where, [...(byPlace.get(where) ?? []), name]);
  }
  return [...byPlace]
    .map(
      ([where, group]) =>
        `${group.join(", ")} cannot be set as a variable. ${where}`,
    )
    .join(" ");
}

export class ManagedEnvNameError extends UnprocessableEntityError {
  constructor(names: readonly string[]) {
    super(managedEnvNamesMessage(names));
    this.name = "ManagedEnvNameError";
  }
}

/** A credential route, as far as the variables it sets go. */
export interface EnvSettingRoute {
  name: string;
  kind: string;
  enabled: boolean;
  credentialSource: string;
  urlEnvVar?: string | null;
  tokenEnvVar?: string | null;
}

/** Each variable the agent's enabled, served routes set, and the route. */
export function routeEnvNames(
  routes: readonly EnvSettingRoute[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of routes) {
    if (!r.enabled || r.kind !== "http" || !r.urlEnvVar) continue;
    if (!isServedCredentialSource(r.kind, r.credentialSource)) continue;
    for (const name of [r.urlEnvVar, r.tokenEnvVar]) {
      if (name && !out.has(name)) out.set(name, r.name);
    }
  }
  return out;
}

/** The refusal of names a route sets, with any names managed elsewhere. */
export class RouteEnvNameError extends UnprocessableEntityError {
  constructor(
    refused: ReadonlyMap<string, string>,
    managed: readonly string[] = [],
  ) {
    const parts = [...refused].map(
      ([name, route]) =>
        `${name} cannot be set as a variable: the credential route ${route} already sets it. Change or disable that route on the Connections tab first.`,
    );
    if (managed.length > 0) parts.unshift(managedEnvNamesMessage(managed));
    super(parts.join(" "));
    this.name = "RouteEnvNameError";
  }
}

/** The stored variables a write is compared with. */
export interface ManagedEnvStore {
  /** Decrypted value of an enabled variable, or null. */
  getValue(agentId: string, key: string): Promise<string | null>;
  getByAgentId(agentId: string): Promise<{ secretKeys: string[] } | null>;
}

export interface ManagedEnvWriteOptions {
  agentId: string;
  /** The variables the caller is writing. */
  env: Readonly<Record<string, string>>;
  /** The names the caller marks secret, when it gives a set. */
  secretKeys?: ReadonlySet<string>;
  /**
   * AgentEnvService. Without `getValue` no leftover can be matched, so every
   * one is refused.
   */
  store: Partial<ManagedEnvStore>;
  /** The agent's credential routes; absent when the admin serves none. */
  listRoutes?: () => Promise<readonly EnvSettingRoute[]>;
  /**
   * Whether the agent signs in by workload identity federation. Its Anthropic
   * credential names are then left to AgentEnvService, whose refusal says why.
   */
  isFederated?: () => Promise<boolean>;
}

/** What to pass to AgentEnvService. */
export interface ManagedEnvWrite {
  env: Record<string, string>;
  /** Undefined when the caller gave no set: stored flags are then kept. */
  secretKeys: Set<string> | undefined;
}

/** A leftover re-submitted unchanged. */
interface UnchangedLeftover {
  value: string;
  secret: boolean;
}

/** The stored variable when `value` is its value (or its mask), else null. */
async function unchangedLeftover(
  opts: ManagedEnvWriteOptions,
  key: string,
  value: string,
): Promise<UnchangedLeftover | null> {
  const stored = (await opts.store.getValue?.(opts.agentId, key)) ?? null;
  if (stored === null) return null;
  const same = secretsEqual(value, stored);
  if (!same && value !== MASKED_VALUE) return null;
  const read = await opts.store.getByAgentId?.(opts.agentId);
  const secret = read?.secretKeys.includes(key) ?? false;
  return same || secret ? { value: stored, secret } : null;
}

/**
 * The variables to write for a caller's `env`: `env` itself, with a masked
 * leftover replaced by its stored value, and the caller's `secretKeys` plus
 * every leftover that is stored as secret. 422 (ManagedEnvNameError), naming
 * every refused name, when a managed name is new or changed, or
 * RouteEnvNameError when a name a route sets is: nothing should then be
 * written.
 */
export async function assertManagedEnvWrite(
  opts: ManagedEnvWriteOptions,
): Promise<ManagedEnvWrite> {
  const env: Record<string, string> = { ...opts.env };
  const secretKeys = opts.secretKeys && new Set(opts.secretKeys);
  const out: ManagedEnvWrite = { env, secretKeys };
  const refused: string[] = [];
  const routeNames: ReadonlyMap<string, string> =
    opts.listRoutes && Object.keys(opts.env).length > 0
      ? routeEnvNames(await opts.listRoutes())
      : new Map();
  const refusedByRoute = new Map<string, string>();
  for (const [key, value] of Object.entries(opts.env)) {
    const managed = whereToSetManagedName(key) !== null;
    const route = routeNames.get(key);
    if (!managed && route === undefined) continue;
    const leftover = await unchangedLeftover(opts, key, value);
    if (leftover === null) {
      if (managed) refused.push(key);
      else if (route !== undefined) refusedByRoute.set(key, route);
      continue;
    }
    env[key] = leftover.value;
    // Clearing the flag would show a write-only value on the next read.
    if (leftover.secret) secretKeys?.add(key);
  }
  if (refused.length === 0 && refusedByRoute.size === 0) return out;
  const federated = refused.some((k) => ANTHROPIC_CREDENTIAL_KEYS.includes(k))
    ? await opts.isFederated?.()
    : false;
  const named = federated
    ? refused.filter((k) => !ANTHROPIC_CREDENTIAL_KEYS.includes(k))
    : refused;
  if (refusedByRoute.size > 0) {
    throw new RouteEnvNameError(refusedByRoute, named);
  }
  if (named.length > 0) throw new ManagedEnvNameError(named);
  return out;
}
