/**
 * admin/src/model-sign-in.ts
 * How an agent signs in to its model: the methods, the format check of each
 * pasted value, what an existing agent is inferred to use and what the config
 * bundle delivers for a chosen method. Pure; no value is ever logged or put in
 * a message.
 *
 * An agent with no stored method (`Agent.modelSignIn` null) is delivered
 * exactly what it was before.
 */

import { UnprocessableEntityError } from "./errors.ts";

export type ModelSignInMethod =
  | "claude_subscription"
  | "claude_api_key"
  | "gateway"
  | "codex_api_key"
  | "workload_identity"
  | "host";

/** The variable a gateway's address is delivered as (not a secret). */
export const GATEWAY_BASE_URL_ENV: string = "ANTHROPIC_BASE_URL";

/** One method, as the forms and the delivery rules know it. */
export interface ModelSignInDefinition {
  id: ModelSignInMethod;
  label: string;
  /** What to paste and how to get it. */
  help: string;
  /** The variable its credential is delivered as; null when it has none. */
  credentialEnv: string | null;
  /** The runtime it belongs to; null works with either. */
  runtime: "claude" | "codex" | null;
  placeholder: string;
}

export const MODEL_SIGN_IN_METHODS: readonly ModelSignInDefinition[] = [
  {
    id: "claude_subscription",
    label: "Claude subscription token",
    help: "Run `claude setup-token` on a machine signed in to your Claude subscription and paste the token it prints (it starts with sk-ant-oat).",
    credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN",
    runtime: "claude",
    placeholder: "sk-ant-oat01-...",
  },
  {
    id: "claude_api_key",
    label: "Claude API key",
    help: "Create a key in the Anthropic console under API keys and paste it (it starts with sk-ant-api).",
    credentialEnv: "ANTHROPIC_API_KEY",
    runtime: "claude",
    placeholder: "sk-ant-api03-...",
  },
  {
    id: "gateway",
    label: "Gateway",
    help: "Enter the address of your Anthropic-compatible gateway and the token it issued to you.",
    credentialEnv: "ANTHROPIC_AUTH_TOKEN",
    runtime: "claude",
    placeholder: "gateway token",
  },
  {
    id: "codex_api_key",
    label: "Codex API key",
    help: "Create a key on the OpenAI platform under API keys and paste it (it starts with sk-). The agent runs on Codex.",
    credentialEnv: "CODEX_API_KEY",
    runtime: "codex",
    placeholder: "sk-...",
  },
  {
    id: "workload_identity",
    label: "Workload identity",
    help: "The platform signs the agent in with its own identity. There is nothing to paste.",
    credentialEnv: null,
    runtime: "claude",
    placeholder: "",
  },
  {
    id: "host",
    label: "Handled by the host",
    help: "The machine or deployment that runs the agent is already signed in. The platform delivers no model credential.",
    credentialEnv: null,
    runtime: null,
    placeholder: "",
  },
];

/** Every variable some method delivers a credential as. */
export const MODEL_CREDENTIAL_ENV_NAMES: readonly string[] =
  MODEL_SIGN_IN_METHODS.flatMap((m) => m.credentialEnv ?? []);

/** Whether the sign-in setting supplies this variable. */
export function isModelSignInEnv(name: string): boolean {
  return (
    name === GATEWAY_BASE_URL_ENV || MODEL_CREDENTIAL_ENV_NAMES.includes(name)
  );
}

export function modelSignInDefinition(
  id: unknown,
): ModelSignInDefinition | undefined {
  return MODEL_SIGN_IN_METHODS.find((m) => m.id === id);
}

export function isModelSignInMethod(id: unknown): id is ModelSignInMethod {
  return modelSignInDefinition(id) !== undefined;
}

/** The variables an agent using `method` must have. */
export function modelSignInRequiredEnv(method: ModelSignInMethod): string[] {
  const env = modelSignInDefinition(method)?.credentialEnv;
  if (!env) return [];
  return method === "gateway" ? [GATEWAY_BASE_URL_ENV, env] : [env];
}

// ─── Format checks ────────────────────────────────────────────────────────────

const SUBSCRIPTION_PREFIX = "sk-ant-oat";
const API_KEY_PREFIX = "sk-ant-api";

/** Why `value` is the wrong token for `method`, or null. Never quotes it. */
function formatProblem(
  method: ModelSignInMethod,
  value: string,
): string | null {
  const isSubscription = value.startsWith(SUBSCRIPTION_PREFIX);
  switch (method) {
    case "claude_subscription":
      return isSubscription
        ? null
        : `A Claude subscription token starts with ${SUBSCRIPTION_PREFIX}; this is another kind of token.`;
    case "claude_api_key":
      if (isSubscription) {
        return "This is a subscription token: choose Claude subscription token.";
      }
      return value.startsWith(API_KEY_PREFIX)
        ? null
        : `A Claude API key starts with ${API_KEY_PREFIX}.`;
    case "gateway":
      return isSubscription
        ? "A subscription token does not work through a gateway: paste the gateway's own token."
        : null;
    case "codex_api_key":
      if (value.startsWith("sk-ant-")) {
        return "This is an Anthropic token: a Codex API key comes from the OpenAI platform.";
      }
      return value.startsWith("sk-")
        ? null
        : "A Codex API key starts with sk-.";
    default:
      return "This method takes no value.";
  }
}

/** The pasted credential, trimmed, or a 422 saying what is wrong with it. */
export function checkModelSignInValue(
  method: ModelSignInMethod,
  raw: string,
): string {
  const value = raw.trim();
  const label = modelSignInDefinition(method)?.label ?? method;
  let problem: string | null;
  if (!modelSignInDefinition(method)?.credentialEnv) {
    problem = "This method takes no value.";
  } else if (value === "") {
    problem = `Paste the value for ${label}.`;
  } else if (!/^[\x21-\x7e]+$/.test(value)) {
    problem =
      "The value has spaces or line breaks in it: copy it again as one line.";
  } else {
    problem = formatProblem(method, value);
  }
  if (problem) throw new UnprocessableEntityError(problem);
  return value;
}

/** The gateway address, trimmed, or a 422. */
export function checkModelSignInBaseUrl(raw: string): string {
  const value = raw.trim();
  const url = URL.canParse(value) ? new URL(value) : null;
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new UnprocessableEntityError(
      "The gateway address must be an http or https URL with no user, password or query in it.",
    );
  }
  return value;
}

// ─── Inference ────────────────────────────────────────────────────────────────

/** What is known about an agent's sign-in without reading any value. */
export interface InferModelSignInInput {
  /** Variables the agent is given: env keys and exposed secret names. */
  names: ReadonlySet<string>;
  /** `claude` or `codex`. */
  runtime: string;
  selfHosted: boolean;
  /** Anthropic workload identity federation signs the agent in. */
  federated: boolean;
}

/**
 * The method an agent with none stored is using, or null when it has nothing
 * that signs it in. Follows the order the model client reads credentials in.
 */
export function inferModelSignIn(
  input: InferModelSignInInput,
): ModelSignInMethod | null {
  const { names } = input;
  const fallback = input.selfHosted ? "host" : null;
  if (input.runtime === "codex") {
    return names.has("CODEX_API_KEY") ? "codex_api_key" : fallback;
  }
  if (input.federated) return "workload_identity";
  const gatewayUrl = names.has(GATEWAY_BASE_URL_ENV);
  if (
    names.has("ANTHROPIC_AUTH_TOKEN") ||
    (gatewayUrl && names.has("ANTHROPIC_API_KEY"))
  ) {
    return "gateway";
  }
  if (names.has("ANTHROPIC_API_KEY")) return "claude_api_key";
  if (names.has("CLAUDE_CODE_OAUTH_TOKEN")) return "claude_subscription";
  return fallback;
}

// ─── Delivery ─────────────────────────────────────────────────────────────────

/** Where and how an agent runs, as far as a method cares. */
export interface ModelSignInFit {
  runtime: string;
  selfHosted: boolean;
  federated: boolean;
}

/**
 * Why the agent cannot use `method`, or null. Workload identity needs
 * federation; a federated agent takes no Claude credential.
 */
export function modelSignInUnfit(
  method: ModelSignInMethod,
  agent: ModelSignInFit,
): string | null {
  if (method === "workload_identity") {
    return agent.federated
      ? null
      : "This agent does not use workload identity: choose another method.";
  }
  if (
    agent.federated &&
    !agent.selfHosted &&
    modelSignInDefinition(method)?.runtime === "claude"
  ) {
    return "This agent signs in with workload identity, so it takes no Claude credential.";
  }
  return null;
}

/**
 * The stored method if the agent can use it as it now runs: right runtime and
 * federation. Undefined for one saved before either changed.
 */
export function activeModelSignIn(
  method: string | null | undefined,
  agent: ModelSignInFit,
): ModelSignInDefinition | undefined {
  const def = modelSignInDefinition(method);
  if (!def || (def.runtime !== null && def.runtime !== agent.runtime)) {
    return undefined;
  }
  return modelSignInUnfit(def.id, agent) === null ? def : undefined;
}

/** An account secret chosen as the method's credential. */
export interface PickedModelCredential {
  /** Null when it cannot be read: nothing is delivered in its place. */
  value: string | null;
}

export interface ApplyModelSignInOptions {
  env: Record<string, string>;
  /** The agent's stored method. */
  method: string | null | undefined;
  picked?: PickedModelCredential;
  selfHosted: boolean;
  federated: boolean;
}

/**
 * The stored method if delivery acts on it. Looser than activeModelSignIn: a
 * Claude method on a federated agent still strips the other credentials.
 */
export function deliveredModelSignIn(
  method: string | null | undefined,
  agent: Pick<ModelSignInFit, "runtime" | "federated">,
): ModelSignInDefinition | undefined {
  const def = modelSignInDefinition(method);
  if (!def || (def.runtime !== null && def.runtime !== agent.runtime)) {
    return undefined;
  }
  return def.id === "workload_identity" && !agent.federated ? undefined : def;
}

/**
 * The env with only the chosen method's credential in it. With no method, or
 * one delivery does not act on (another runtime, no federation), `env` itself.
 */
export function applyModelSignIn(
  opts: ApplyModelSignInOptions,
): Record<string, string> {
  const def = deliveredModelSignIn(opts.method, {
    runtime: opts.env.SHIPWRIGHT_AGENT_RUNTIME || "claude",
    federated: opts.federated,
  });
  if (!def) return opts.env;

  const out = { ...opts.env };
  for (const name of undeliveredByModelSignIn(def.id)) delete out[name];
  if (opts.picked && def.credentialEnv) {
    if (opts.picked.value === null) delete out[def.credentialEnv];
    else out[def.credentialEnv] = opts.picked.value;
  }
  return out;
}

/** The variables an agent using `method` is never given. */
export function undeliveredByModelSignIn(method: ModelSignInMethod): string[] {
  const own = modelSignInDefinition(method)?.credentialEnv;
  const names = MODEL_CREDENTIAL_ENV_NAMES.filter((n) => n !== own);
  // A gateway address left behind would send the next credential to it.
  return method === "gateway" ? names : [...names, GATEWAY_BASE_URL_ENV];
}
