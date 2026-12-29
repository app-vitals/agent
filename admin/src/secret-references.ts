/**
 * admin/src/secret-references.ts
 * Delivery of stored secrets (secret-store.ts) to an agent: `secret:NAME`
 * credential routes, MCP server secret headers and exposed secrets in the
 * config bundle env. Everything resolves on the server, so the runtime sees an
 * ordinary literal credential, header or env var.
 *
 * - A reference resolves only against the agent's effective secrets.
 * - Where a shared account secret is sent is the account owner's choice (or an
 *   admin's). Their write records a fingerprint of the destination
 *   (decideSecretApproval); without a matching fingerprint the reference gets
 *   no account value, whoever changed what since: a route an agent member
 *   wrote, a secret attached later, a moved agent.
 * - Whatever cannot be resolved is left out; a reference name or an empty
 *   value never stands in for a credential.
 */

import { createHash } from "node:crypto";
import { RECORD_ONLY_CREDENTIAL_NAMES } from "@app-vitals/agent-lib/credential-source";
import { ForbiddenError } from "./errors.ts";
import type { EffectiveSecret, ResolvedAgentSecret } from "./secret-store.ts";

/** Credential source of a route that references a secret: `secret:NAME`. */
export const SECRET_SOURCE_PREFIX: string = "secret:";

/** What the writer of a route or MCP server may do with references. */
export interface SecretReferenceScope {
  /** An admin, or the owner of the agent's account. */
  mayUseAccountSecrets: boolean;
}

/** The scope of a writer that names none: the agent's own secrets only. */
export const NO_ACCOUNT_SECRET_SCOPE: SecretReferenceScope = {
  mayUseAccountSecrets: false,
};

/** The slice of SecretStoreService that references need. */
export interface ReferencedSecretStore {
  listEffectiveSecrets(agentId: string): Promise<EffectiveSecret[]>;
  resolveReferencedSecrets(
    agentId: string,
    names: readonly string[],
  ): Promise<ResolvedAgentSecret[]>;
}

/** The slice of SecretStoreService that bundle env composition needs. */
export interface ExposedSecretStore {
  resolveExposedSecrets(agentId: string): Promise<ResolvedAgentSecret[]>;
}

/**
 * A digest of everything that decides where a referenced secret goes and what
 * it can do there. `parts` must have a stable order (arrays, not objects).
 * Holds no secret value.
 */
export function secretDestinationFingerprint(
  parts: readonly unknown[],
): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** The stored row before an update. */
export interface PreviousSecretApproval {
  /** The recorded approval. */
  approval: string | null;
  /** The fingerprint of the definition as it was. */
  fingerprint: string;
}

export interface DecideSecretApprovalOptions {
  agentId: string;
  /** Secret names the definition being saved references. */
  names: readonly string[];
  /** Fingerprint of the definition being saved. */
  fingerprint: string;
  /** Null on a create. */
  previous: PreviousSecretApproval | null;
  /** The request itself set the reference. */
  referenceSet: boolean;
  scope: SecretReferenceScope;
  store: ReferencedSecretStore | undefined;
}

/**
 * The approval to store with a saved definition. An owner or admin approves by
 * creating it, setting its reference, or changing an already approved one.
 * Anyone else keeps an approval only while the fingerprint is unchanged, and
 * gets a 403 for pointing a new destination at a shared account secret.
 */
export async function decideSecretApproval(
  opts: DecideSecretApprovalOptions,
): Promise<string | null> {
  const { names, fingerprint, previous } = opts;
  if (names.length === 0) return null;
  if (previous?.approval === fingerprint) return fingerprint;
  if (
    opts.scope.mayUseAccountSecrets &&
    (previous === null ||
      opts.referenceSet ||
      previous.approval === previous.fingerprint)
  ) {
    return fingerprint;
  }
  if (previous?.fingerprint === fingerprint) return null;
  const effective =
    (await opts.store?.listEffectiveSecrets(opts.agentId)) ?? [];
  const shared = effective.find(
    (s) => s.source === "account" && names.includes(s.name),
  );
  if (shared) {
    throw new ForbiddenError(
      `${shared.name} is a shared account secret: only the account owner or an admin can choose where it is sent`,
    );
  }
  return null;
}

/** The referenced secrets by name; empty without a store or a name. */
export async function loadReferencedSecrets(
  store: ReferencedSecretStore | undefined,
  agentId: string,
  names: readonly string[],
): Promise<Map<string, ResolvedAgentSecret>> {
  if (!store || names.length === 0) return new Map();
  const secrets = await store.resolveReferencedSecrets(agentId, [
    ...new Set(names),
  ]);
  return new Map(secrets.map((s) => [s.name, s]));
}

/** Characters an HTTP header value can carry. */
const HEADER_VALUE_RE = /^[\t\x20-\x7e\x80-\xff]+$/;

/**
 * The value a route or header may send, or null: no secret, a shared one with
 * no approval, or a value no header can carry (an HTTP client's error for one
 * can quote it). Surrounding whitespace is dropped.
 */
export function headerSecretValue(
  secret: ResolvedAgentSecret | undefined,
  approved: boolean,
): string | null {
  if (!secret) return null;
  if (secret.source !== "agent" && !approved) return null;
  const value = secret.value.trim();
  return HEADER_VALUE_RE.test(value) ? value : null;
}

export interface ComposeBundleEnvOptions {
  agentId: string;
  /** The agent's env vars. */
  env: Record<string, string>;
  /** Absent: no secrets are added. */
  store?: ExposedSecretStore;
}

/**
 * The config bundle env: the agent's env vars plus its exposed secrets. An env
 * var wins over a secret of the same name, so an existing var keeps working
 * until it is removed. Names the runtime reads only from its credential record
 * are left out. With nothing to add, `env` itself is returned.
 */
export async function composeBundleEnv(
  opts: ComposeBundleEnvOptions,
): Promise<Record<string, string>> {
  const { env, store } = opts;
  if (!store) return env;
  const added = (await store.resolveExposedSecrets(opts.agentId)).filter(
    (s) =>
      !Object.hasOwn(env, s.name) &&
      !RECORD_ONLY_CREDENTIAL_NAMES.includes(s.name) &&
      // No env var can hold a NUL.
      !s.value.includes("\u0000"),
  );
  if (added.length === 0) return env;
  return {
    ...env,
    ...Object.fromEntries(added.map((s) => [s.name, s.value])),
  };
}
