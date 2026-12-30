/**
 * admin/src/config-env.ts
 * The env of an agent's config bundle, in delivery order: exposed secrets
 * (secret-references.ts), the chosen model sign-in (model-sign-in-service.ts),
 * then federation's removal of Anthropic credentials. GET /agents/:id/config
 * and the exposed secret names of GET /agents/:id/envs share it, so a name is
 * listed only when the bundle delivers it.
 */

import type { AgentEnvBundle } from "./agent-envs.ts";
import { anthropicCredentialKeysIn } from "./anthropic-credential-guard.ts";
import {
  composeModelSignInEnv,
  type ModelSignInAgentRecord,
} from "./model-sign-in-service.ts";
import {
  composeBundleEnv,
  type ExposedSecretStore,
  type ReferencedSecretStore,
} from "./secret-references.ts";

export interface ComposeConfigEnvOptions {
  agentId: string;
  /** The env vars the caller may read. */
  env: Record<string, string>;
  agent: ModelSignInAgentRecord;
  anthropicFederationEnabled?: boolean;
  /** Absent: no exposed secrets are added. */
  exposedStore?: ExposedSecretStore;
  /** Absent: a chosen account secret is not delivered. */
  signInStore?: Pick<ReferencedSecretStore, "resolveReferencedSecrets">;
  /** Skip the sign-in warning, for a read that delivers nothing. */
  quiet?: boolean;
}

export interface ComposedConfigEnv {
  env: Record<string, string>;
  /** Names of the exposed secrets `env` carries, sorted. */
  exposedSecretKeys: string[];
  /** Anthropic credential names removed under federation. */
  blockedKeys: string[];
}

export async function composeConfigEnv(
  opts: ComposeConfigEnvOptions,
): Promise<ComposedConfigEnv> {
  const { agentId, agent, anthropicFederationEnabled } = opts;
  const bundled = await composeBundleEnv({
    agentId,
    env: opts.env,
    store: opts.exposedStore,
  });
  // A chosen sign-in method delivers its own credential and no other.
  let env = await composeModelSignInEnv({
    agentId,
    env: bundled,
    agent,
    anthropicFederationEnabled,
    store: opts.signInStore,
    quiet: opts.quiet,
  });
  // WIF-2.1: with federation enabled, a non-self-hosted agent must never be
  // handed Anthropic credentials, even ones already stored.
  const blockedKeys =
    anthropicFederationEnabled && !agent.selfHosted
      ? anthropicCredentialKeysIn(Object.keys(env))
      : [];
  if (blockedKeys.length > 0) {
    env = Object.fromEntries(
      Object.entries(env).filter(([k]) => !blockedKeys.includes(k)),
    );
  }
  // Added by the secrets, and still carrying that value (the sign-in trims the
  // one it delivers).
  const exposedSecretKeys = Object.keys(bundled)
    .filter(
      (k) =>
        !Object.hasOwn(opts.env, k) &&
        Object.hasOwn(env, k) &&
        env[k]?.trim() === bundled[k]?.trim(),
    )
    .sort();
  return { env, exposedSecretKeys, blockedKeys };
}

/** The agent read the lister needs. */
export interface ConfigEnvAgents {
  getById(agentId: string): Promise<ModelSignInAgentRecord | null>;
}

/** The env read the lister needs. */
export interface ConfigEnvBundles {
  getConfigBundle(agentId: string): Promise<AgentEnvBundle | null>;
}

export interface ExposedSecretKeyListerDeps {
  agentService: ConfigEnvAgents;
  agentEnvService: ConfigEnvBundles;
  agentSecretService?: ExposedSecretStore;
  modelSignInSecretStore?: Pick<
    ReferencedSecretStore,
    "resolveReferencedSecrets"
  >;
  anthropicFederationEnabled?: boolean;
}

/** Names only of the exposed secrets the agent's own config bundle carries. */
export type ListExposedSecretKeys = (agentId: string) => Promise<string[]>;

export function createExposedSecretKeyLister(
  deps: ExposedSecretKeyListerDeps,
): ListExposedSecretKeys {
  return async (agentId) => {
    const agent = await deps.agentService.getById(agentId);
    if (!agent) return [];
    const bundle = await deps.agentEnvService.getConfigBundle(agentId);
    const { exposedSecretKeys } = await composeConfigEnv({
      agentId,
      env: bundle?.env ?? {},
      agent,
      anthropicFederationEnabled: deps.anthropicFederationEnabled,
      exposedStore: deps.agentSecretService,
      signInStore: deps.modelSignInSecretStore,
      quiet: true,
    });
    return exposedSecretKeys;
  };
}
