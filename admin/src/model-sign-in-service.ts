/**
 * admin/src/model-sign-in-service.ts
 * Choosing how an agent signs in to its model and providing the value in one
 * step (rules: model-sign-in.ts), and the config bundle's part of it.
 *
 * - A pasted value becomes one of the agent's own secrets, exposed under the
 *   method's variable; an env var of that name is removed so it cannot win.
 * - A chosen account secret keeps its own name: the agent records the name and
 *   delivery puts the value under the method's variable. Only admins and the
 *   account owner may choose one, or save while one is chosen. For a gateway
 *   the address they saved is recorded too: once the agent's address is any
 *   other, whatever changed it, the secret is not delivered.
 * - Nothing of the previous method is deleted except such env vars; delivery
 *   leaves it out (applyModelSignIn).
 * - No value is read back, returned, logged or put in an error.
 */

import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import {
  applyModelSignIn,
  checkModelSignInBaseUrl,
  checkModelSignInValue,
  GATEWAY_BASE_URL_ENV,
  type ModelSignInDefinition,
  type ModelSignInMethod,
  modelSignInDefinition,
  modelSignInUnfit,
} from "./model-sign-in.ts";
import type { ReferencedSecretStore } from "./secret-references.ts";
import type { SecretStoreService } from "./secret-store.ts";

/** What a form or API request chooses. */
export interface ModelSignInInput {
  method: string;
  /** A pasted credential. */
  value?: string;
  /** Gateway only. */
  baseUrl?: string;
  /** An account secret to use instead of a pasted value. */
  secretId?: string;
}

/** Who is saving. */
export interface ModelSignInScope {
  /** An admin, or the owner of the agent's account. */
  mayUseAccountSecrets: boolean;
}

/** The choice as stored. */
export interface ModelSignInChoice {
  method: ModelSignInMethod;
  /** The account secret chosen as the credential, by name. */
  secretName: string | null;
}

/** The agent fields a sign-in is decided on. */
export interface ModelSignInAgentRecord {
  accountId?: string | null;
  selfHosted?: boolean;
  anthropicFederationRuleId?: string | null;
  modelSignIn?: string | null;
  modelSignInSecret?: string | null;
  /** The gateway address the account secret may be sent to. */
  modelSignInApprovedUrl?: string | null;
}

export interface ModelSignInAgents {
  getById(id: string): Promise<ModelSignInAgentRecord | null>;
  setModelSignIn(
    id: string,
    method: string,
    secretName: string | null,
    approvedUrl: string | null,
  ): Promise<void>;
}

/** The env var rows of an agent; secret values come back masked. */
export interface ModelSignInEnvStore {
  getByAgentId(
    agentId: string,
  ): Promise<{ env: Record<string, string> } | null>;
  patch(
    agentId: string,
    env: Record<string, string>,
    secretKeys?: Set<string>,
  ): Promise<void>;
  deleteKey(agentId: string, key: string): Promise<void>;
}

/** The slice of SecretStoreService a sign-in uses. */
export interface ModelSignInSecretStore {
  listEffectiveSecrets: SecretStoreService["listEffectiveSecrets"];
  listAccountSecrets: SecretStoreService["listAccountSecrets"];
  setAgentSecret: SecretStoreService["setAgentSecret"];
  attachAccountSecret: SecretStoreService["attachAccountSecret"];
}

export interface ModelSignInServiceDeps {
  agents: ModelSignInAgents;
  env: ModelSignInEnvStore;
  secrets: ModelSignInSecretStore;
  /** Shared Anthropic federation is on. */
  anthropicFederationEnabled?: boolean;
}

/** Whether workload identity federation signs this agent in. */
export function isFederatedSignIn(
  agent: ModelSignInAgentRecord,
  anthropicFederationEnabled: boolean | undefined,
): boolean {
  if (agent.anthropicFederationRuleId) return true;
  return Boolean(anthropicFederationEnabled) && !agent.selfHosted;
}

/** A request's fields after the checks that need no stored state. */
export interface CheckedModelSignIn {
  definition: ModelSignInDefinition;
  value: string | undefined;
  baseUrl: string | undefined;
  secretId: string | undefined;
}

/** Method and format checks. 422 with a message that quotes no value. */
export function checkModelSignInInput(
  input: ModelSignInInput,
): CheckedModelSignIn {
  const definition = modelSignInDefinition(input.method);
  if (!definition) {
    throw new UnprocessableEntityError("Choose a sign-in method.");
  }
  const present = (v: string | undefined) =>
    v === undefined || v.trim() === "" ? undefined : v;
  const raw = present(input.value);
  const secretId = present(input.secretId);
  const baseUrl = present(input.baseUrl);
  if (raw !== undefined && secretId !== undefined) {
    throw new UnprocessableEntityError(
      "Paste a value or choose an account secret, not both.",
    );
  }
  if (secretId !== undefined && !definition.credentialEnv) {
    throw new UnprocessableEntityError("This method takes no value.");
  }
  if (baseUrl !== undefined && definition.id !== "gateway") {
    throw new UnprocessableEntityError("Only a gateway has an address.");
  }
  return {
    definition,
    value:
      raw === undefined ? undefined : checkModelSignInValue(definition.id, raw),
    baseUrl:
      baseUrl === undefined ? undefined : checkModelSignInBaseUrl(baseUrl),
    secretId,
  };
}

const NEEDS_OWNER =
  "Only the account owner or an admin can use an account secret to sign in.";

export class ModelSignInService {
  constructor(private readonly deps: ModelSignInServiceDeps) {}

  /** Saves the method and what it needs. Everything is checked before a write. */
  async save(
    agentId: string,
    input: ModelSignInInput,
    scope: ModelSignInScope,
  ): Promise<ModelSignInChoice> {
    const { agents, env, secrets } = this.deps;
    const agent = await agents.getById(agentId);
    if (!agent) throw new NotFoundError("agent not found");
    const { definition, value, baseUrl, secretId } =
      checkModelSignInInput(input);
    const method = definition.id;
    const target = definition.credentialEnv;
    const current = (await env.getByAgentId(agentId))?.env ?? {};
    const runtime = current.SHIPWRIGHT_AGENT_RUNTIME || "claude";
    const unfit = modelSignInUnfit(method, {
      runtime,
      selfHosted: agent.selfHosted === true,
      federated: isFederatedSignIn(agent, this.deps.anthropicFederationEnabled),
    });
    if (unfit) throw new UnprocessableEntityError(unfit);

    const effective = await secrets.listEffectiveSecrets(agentId);
    let picked: string | null = null;
    let attach: string | null = null;
    if (secretId !== undefined) {
      if (!scope.mayUseAccountSecrets || !agent.accountId) {
        throw new ForbiddenError(NEEDS_OWNER);
      }
      const shared = (await secrets.listAccountSecrets(agent.accountId)).find(
        (s) => s.id === secretId,
      );
      if (!shared) throw new NotFoundError("account secret not found");
      const same = effective.find((s) => s.name === shared.name);
      if (same?.source === "agent") {
        throw new ConflictError(
          `The agent's own secret ${shared.name} overrides the account secret: delete it first.`,
        );
      }
      picked = shared.name;
      if (!same) attach = shared.id;
    } else if (value === undefined && method === agent.modelSignIn) {
      picked = agent.modelSignInSecret ?? null;
      if (picked !== null && !scope.mayUseAccountSecrets) {
        throw new ForbiddenError(NEEDS_OWNER);
      }
      if (picked !== null && !effective.some((s) => s.name === picked)) {
        throw new UnprocessableEntityError(
          `Account secret ${picked} is no longer available to this agent: choose another one or paste a value.`,
        );
      }
    }

    // Keeping an address counts only if it is the one already approved: a
    // member may have changed it since.
    let approvedUrl: string | null = null;
    if (method === "gateway" && picked !== null) {
      const kept = current[GATEWAY_BASE_URL_ENV];
      approvedUrl =
        baseUrl ??
        (kept === agent.modelSignInApprovedUrl ? (kept ?? null) : null);
      if (approvedUrl === null) {
        throw new UnprocessableEntityError(
          "Enter the gateway address: an account secret is only sent to the address saved with it.",
        );
      }
    }

    // Without a new value, one the agent already has must be there.
    let exposeOwn = false;
    if (target && value === undefined && picked === null) {
      const secret = effective.find((s) => s.name === target);
      const inEnv = Object.hasOwn(current, target);
      if (!inEnv && secret?.delivery !== "exposed") {
        if (secret?.source !== "agent") {
          throw new UnprocessableEntityError(
            `Paste the value for ${definition.label}.`,
          );
        }
        exposeOwn = true;
      }
    }
    if (
      method === "gateway" &&
      baseUrl === undefined &&
      !Object.hasOwn(current, GATEWAY_BASE_URL_ENV) &&
      !effective.some(
        (s) => s.name === GATEWAY_BASE_URL_ENV && s.delivery === "exposed",
      )
    ) {
      throw new UnprocessableEntityError("Enter the gateway address.");
    }

    if (attach !== null && agent.accountId) {
      // Brokered under its own name: only the sign-in exposes it.
      await secrets.attachAccountSecret(agent.accountId, attach, {
        agentId,
        delivery: "broker",
      });
    }
    if (target && value !== undefined) {
      await secrets.setAgentSecret(agentId, target, {
        value,
        delivery: "exposed",
      });
      // An env var of the same name would win over the new value.
      if (Object.hasOwn(current, target)) {
        await env.deleteKey(agentId, target);
      }
    } else if (target && exposeOwn) {
      await secrets.setAgentSecret(agentId, target, { delivery: "exposed" });
    }
    const vars: Record<string, string> = {};
    if (baseUrl !== undefined) vars[GATEWAY_BASE_URL_ENV] = baseUrl;
    if (definition.runtime && definition.runtime !== runtime) {
      vars.SHIPWRIGHT_AGENT_RUNTIME = definition.runtime;
    }
    if (Object.keys(vars).length > 0) {
      await env.patch(agentId, vars, new Set());
    }
    await agents.setModelSignIn(agentId, method, picked, approvedUrl);
    return { method, secretName: picked };
  }
}

export interface ComposeModelSignInOptions {
  agentId: string;
  /** The bundle env after exposed secrets were added. */
  env: Record<string, string>;
  agent: ModelSignInAgentRecord;
  anthropicFederationEnabled?: boolean;
  /** Absent: a chosen account secret is not delivered. */
  store?: Pick<ReferencedSecretStore, "resolveReferencedSecrets">;
  /** Do not log a withheld account secret. */
  quiet?: boolean;
}

/**
 * The bundle env for the agent's chosen method: `env` itself when none was
 * chosen.
 */
export async function composeModelSignInEnv(
  opts: ComposeModelSignInOptions,
): Promise<Record<string, string>> {
  const { agent, env } = opts;
  if (!agent.modelSignIn) return env;
  let picked: { value: string | null } | undefined;
  const name = agent.modelSignInSecret;
  if (name) {
    // Compared with what is delivered, so every source of the address counts.
    const redirected =
      agent.modelSignIn === "gateway" &&
      env[GATEWAY_BASE_URL_ENV] !== agent.modelSignInApprovedUrl;
    if (redirected && opts.store && !opts.quiet) {
      console.warn(
        `[model-sign-in] account secret ${name} withheld from agent ${opts.agentId}: the gateway address is not the one saved with it`,
      );
    }
    const found = redirected
      ? undefined
      : (
          await opts.store?.resolveReferencedSecrets(opts.agentId, [name])
        )?.find((s) => s.name === name);
    const value = found?.value.trim() ?? "";
    picked = { value: value && !value.includes("\u0000") ? value : null };
  }
  return applyModelSignIn({
    env,
    method: agent.modelSignIn,
    picked,
    selfHosted: agent.selfHosted === true,
    federated: isFederatedSignIn(agent, opts.anthropicFederationEnabled),
  });
}
