/**
 * admin/src/agent-template-items.ts
 * ATP-1.1: AgentTemplateItem kinds, row source markers, and the at-rest
 * encryption of template item payloads.
 *
 * An env item's payload is `{ value, secret? }`; `value` is encrypted with the
 * same TokenCrypto (AES-256-GCM, SHIPWRIGHT_ENCRYPTION_KEY) that AgentEnvService
 * uses for AgentEnv.value, so copying a template env onto an agent is a
 * decrypt-then-encrypt with one key. Other kinds hold no secrets and pass
 * through unchanged.
 */

import type { Prisma } from "../prisma/client/client.ts";
import {
  validateMarketplaceName,
  validateMarketplaceRef,
  validateMarketplaceSource,
} from "./agent-marketplaces.ts";
import { RUNTIME_CREDENTIAL_NAMES } from "./agent-runtime-credentials.ts";
import { ANTHROPIC_CREDENTIAL_KEYS } from "./anthropic-credential-guard.ts";
import { UnprocessableEntityError } from "./errors.ts";
import type { TokenCrypto } from "./token-crypto.ts";

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const AGENT_TEMPLATE_ITEM_KINDS = [
  "env",
  "tool",
  "plugin",
  "cron",
  "marketplace",
  "setting",
  "phaseMethodology",
] as const;
/**
 * A `phaseMethodology` item (key = phase name, payload `{ subagentType }`)
 * names the subagent type an agent uses for one pipeline phase. Phases and
 * values are owned by the extension that supplies the phase-methodology port;
 * the platform only validates through that port's optional `validate`.
 */
export type AgentTemplateItemKind = (typeof AGENT_TEMPLATE_ITEM_KINDS)[number];

/**
 * Agent fields a `setting` template item may carry (key = field name,
 * payload = `{ value: boolean }`). A setting is applied once, when an agent is
 * created from the template; it never changes an existing agent (the boot
 * reconcile and template-write fan-out skip it). Extend this allowlist to
 * expose another boolean agent field. Integer fields (such as
 * `reviewRetentionDays`) cannot be template settings: the payload is boolean.
 */
// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const TEMPLATE_SETTING_KEYS = [
  "restrictSlackToMembers",
  "reviewOnRequest",
] as const;
export type TemplateSettingKey = (typeof TEMPLATE_SETTING_KEYS)[number];

export function isTemplateSettingKey(key: string): key is TemplateSettingKey {
  return (TEMPLATE_SETTING_KEYS as readonly string[]).includes(key);
}

/** One agent setting whose value differs from its resolved template's. */
export interface TemplateSettingDrift {
  key: TemplateSettingKey;
  agentValue: boolean;
  templateValue: boolean;
}

/** The agent fields compared against template settings. */
export interface TemplateSettingAgentFields {
  restrictSlackToMembers: boolean;
  reviewOnRequest?: boolean;
}

/**
 * The template settings whose boolean value differs from the agent's. An
 * agent field that is unset counts as true (the column default); a template
 * value that is not a boolean is ignored.
 */
export function computeTemplateSettingDrift(
  agent: TemplateSettingAgentFields,
  wanted: Partial<Record<TemplateSettingKey, boolean>>,
): TemplateSettingDrift[] {
  const drift: TemplateSettingDrift[] = [];
  for (const key of TEMPLATE_SETTING_KEYS) {
    const templateValue = wanted[key];
    const agentValue = agent[key] ?? true;
    if (typeof templateValue === "boolean" && templateValue !== agentValue) {
      drift.push({ key, agentValue, templateValue });
    }
  }
  return drift;
}

/**
 * Settings a template carries that are not agent fields: they are read when
 * something is provisioned for the agent, never copied onto it. Same item
 * shape (`kind: "setting"`, payload `{ value: boolean }`). Boot reconcile,
 * resolveSettings() and the manual "apply template settings" action skip them.
 * `githubAppWorkflows`: request the workflows write permission when a GitHub
 * App is created for an agent (default off).
 */
// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const TEMPLATE_PROVISIONING_SETTING_KEYS = [
  "githubAppWorkflows",
] as const;
export type TemplateProvisioningSettingKey =
  (typeof TEMPLATE_PROVISIONING_SETTING_KEYS)[number];

export function isTemplateProvisioningSettingKey(
  key: string,
): key is TemplateProvisioningSettingKey {
  return (TEMPLATE_PROVISIONING_SETTING_KEYS as readonly string[]).includes(
    key,
  );
}

/** `source` on AgentEnv / AgentTool / AgentPlugin / AgentCronJob. */
// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const ROW_SOURCES = ["template", "custom"] as const;
export type RowSource = (typeof ROW_SOURCES)[number];

/** AgentTemplateItem.payload: a JSON object whose fields depend on `kind`. */
export type TemplateItemPayload = Prisma.InputJsonObject;

/** Returns the payload to store: an env item's `value` encrypted. */
export function sealTemplateItemPayload(
  kind: AgentTemplateItemKind,
  payload: TemplateItemPayload,
  crypto: TokenCrypto,
): TemplateItemPayload {
  if (kind !== "env") return payload;
  if (typeof payload.value !== "string") {
    throw new UnprocessableEntityError(
      "env template item payload needs a string value",
    );
  }
  return { ...payload, value: crypto.encrypt(payload.value) };
}

/** Reverses sealTemplateItemPayload(): an env item's `value` decrypted. */
export function openTemplateItemPayload(
  kind: AgentTemplateItemKind,
  payload: TemplateItemPayload,
  crypto: TokenCrypto,
): TemplateItemPayload {
  if (kind !== "env" || typeof payload.value !== "string") return payload;
  return { ...payload, value: crypto.decrypt(payload.value) };
}

export interface AssertMarketplaceTemplateItemOptions {
  source: string;
  ref?: string | null;
}

/**
 * Throws UnprocessableEntityError (422) unless a marketplace item's key (the
 * marketplace name) and payload ({source, ref?}) pass the same validators as
 * POST /agents/:id/marketplaces.
 */
export function assertMarketplaceTemplateItem(
  key: string,
  payload: AssertMarketplaceTemplateItemOptions,
): void {
  validateMarketplaceName(key);
  validateMarketplaceSource(payload.source);
  validateMarketplaceRef(payload.ref);
}

/**
 * Env keys a template may never carry (ATP-1.3): per-agent credentials that
 * are minted for, or provisioned onto, one specific agent. Copying them from a
 * template would hand every agent the same identity. Every runtime credential
 * name is included: the runtime prefers the record over the env bundle, so a
 * template-written env copy would be shadowed by a stale record value.
 */
export const TEMPLATE_ENV_DENYLIST: ReadonlySet<string> = new Set([
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_APP_ID",
  "SLACK_SIGNING_SECRET",
  "GH_TOKEN",
  "SHIPWRIGHT_AGENT_API_KEY",
  "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
  "SHIPWRIGHT_TASK_STORE_URL",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  ...ANTHROPIC_CREDENTIAL_KEYS,
  ...RUNTIME_CREDENTIAL_NAMES,
]);

/** Throws UnprocessableEntityError (422) for a denylisted env key (case-insensitive). */
export function assertTemplateEnvKeyAllowed(key: string): void {
  if (TEMPLATE_ENV_DENYLIST.has(key.toUpperCase())) {
    throw new UnprocessableEntityError(
      `env key ${key} is a per-agent credential and cannot be set in a template`,
    );
  }
}
