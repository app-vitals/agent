/**
 * admin/src/agent-template-items.ts
 * ATP-1.1: AgentTemplateItem kinds, row source markers, and the at-rest
 * encryption of template item payloads.
 *
 * An env item's payload is `{ value, secret? }`; `value` is encrypted with the
 * same TokenCrypto (AES-256-GCM, SHIPWRIGHT_ENCRYPTION_KEY) that AgentEnvService
 * uses for AgentEnv.value, so copying a template env onto an agent is a
 * decrypt-then-encrypt with one key. Other kinds hold no secrets and pass
 * through unchanged, except an `mcpServer` item's header `credentials`
 * (CFGUX-10.3), whose values are encrypted one by one with the same key, and
 * a `credentialRoute` item's literal `credentialValue` (CFGUX-10.5).
 */

import type { Prisma } from "../prisma/client/client.ts";
import {
  validateMarketplaceName,
  validateMarketplaceRef,
  validateMarketplaceSource,
} from "./agent-marketplaces.ts";
import { RUNTIME_CREDENTIAL_NAMES } from "./agent-runtime-credentials.ts";
import { getTemplateField, TEMPLATE_FIELDS } from "./agent-template-fields.ts";
import {
  openMcpCredentials,
  sealMcpCredentials,
} from "./agent-template-mcp-servers.ts";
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
  "repo",
  "member",
  "mcpServer",
  "credentialRoute",
] as const;
/**
 * A `repo` item (key = `org/repo`, payload `{}`) names a repo new agents get;
 * Sync only ever adds it (see agent-template-repos.ts).
 * A `member` item (key = lowercased email, payload `{}`) names a default
 * member; Sync only ever adds it (see agent-template-members.ts).
 * An `mcpServer` item (key = server name) is an MCP server definition whose
 * header credentials are sealed (see agent-template-mcp-servers.ts).
 * A `credentialRoute` item (key = route name) is a custom credential route
 * whose literal `credentialValue` is sealed (see
 * agent-template-credential-routes.ts).
 * A `phaseMethodology` item (key = phase name, payload `{ subagentType }`)
 * names the subagent type an agent uses for one pipeline phase. Phases and
 * values are owned by the extension that supplies the phase-methodology port;
 * the platform only validates through that port's optional `validate`.
 */
export type AgentTemplateItemKind = (typeof AGENT_TEMPLATE_ITEM_KINDS)[number];

/**
 * Agent fields a `setting` template item may carry (key = field name,
 * payload = `{ value }`, typed by the field). Derived from the registry in
 * agent-template-fields.ts: add a field there to expose it. A setting is
 * applied when an agent is created from the template; Sync later applies a
 * changed template value only to an agent that still holds the last applied
 * value (see classifyTemplateSettings).
 */
export type TemplateSettingKey = (typeof TEMPLATE_FIELDS)[number]["key"];

export const TEMPLATE_SETTING_KEYS: readonly TemplateSettingKey[] =
  TEMPLATE_FIELDS.map((f) => f.key);

export function isTemplateSettingKey(key: string): key is TemplateSettingKey {
  return getTemplateField(key) !== undefined;
}

/**
 * Settings a template carries that are not agent fields: they are read when
 * something is provisioned for the agent, never copied onto it. Same item
 * shape (`kind: "setting"`, payload `{ value: boolean }`). Boot reconcile,
 * resolveSettings() and the manual "apply template settings" action skip them.
 * `githubAppWorkflows`: request the workflows write permission when a GitHub
 * App is created for an agent (default off).
 * `githubAppActions`: request actions write instead of read, so the App can
 * re-run workflow runs (default off).
 */
// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const TEMPLATE_PROVISIONING_SETTING_KEYS = [
  "githubAppWorkflows",
  "githubAppActions",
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

/** `source` on AgentEnv / AgentTool / AgentPlugin / AgentCronJob / AgentMcpServer / AgentCredentialRoute. */
// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const ROW_SOURCES = ["template", "custom"] as const;
export type RowSource = (typeof ROW_SOURCES)[number];

/** AgentTemplateItem.payload: a JSON object whose fields depend on `kind`. */
export type TemplateItemPayload = Prisma.InputJsonObject;

/**
 * Returns the payload to store: an env item's `value` encrypted, an
 * `mcpServer` item's credential values encrypted one by one, or a
 * `credentialRoute` item's literal `credentialValue` encrypted.
 */
export function sealTemplateItemPayload(
  kind: AgentTemplateItemKind,
  payload: TemplateItemPayload,
  crypto: TokenCrypto,
): TemplateItemPayload {
  if (kind === "credentialRoute") {
    if (typeof payload.credentialValue !== "string") {
      throw new UnprocessableEntityError(
        "credentialRoute template items need a string credentialValue",
      );
    }
    return {
      ...payload,
      credentialValue: crypto.encrypt(payload.credentialValue),
    };
  }
  if (kind === "mcpServer") {
    const credentials = payload.credentials;
    if (credentials === undefined || credentials === null) return payload;
    if (typeof credentials !== "object" || Array.isArray(credentials)) {
      throw new UnprocessableEntityError(
        "mcpServer template item credentials must be an object of strings",
      );
    }
    for (const [name, v] of Object.entries(credentials)) {
      if (typeof v !== "string") {
        throw new UnprocessableEntityError(
          `mcpServer template item credential ${name} must be a string`,
        );
      }
    }
    return {
      ...payload,
      credentials: sealMcpCredentials(
        credentials as Record<string, string>,
        crypto,
      ),
    };
  }
  if (kind !== "env") return payload;
  if (typeof payload.value !== "string") {
    throw new UnprocessableEntityError(
      "env template item payload needs a string value",
    );
  }
  return { ...payload, value: crypto.encrypt(payload.value) };
}

/** Reverses sealTemplateItemPayload(): the sealed values decrypted. */
export function openTemplateItemPayload(
  kind: AgentTemplateItemKind,
  payload: TemplateItemPayload,
  crypto: TokenCrypto,
): TemplateItemPayload {
  if (kind === "credentialRoute") {
    if (typeof payload.credentialValue !== "string") return payload;
    return {
      ...payload,
      credentialValue: crypto.decrypt(payload.credentialValue),
    };
  }
  if (kind === "mcpServer") {
    const credentials = payload.credentials;
    if (
      typeof credentials !== "object" ||
      credentials === null ||
      Array.isArray(credentials)
    ) {
      return payload;
    }
    return {
      ...payload,
      credentials: openMcpCredentials(
        credentials as Record<string, unknown>,
        crypto,
      ),
    };
  }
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
 * name is included: the runtime reads it from the record only, so a
 * template-written env copy would be ignored.
 */
export const TEMPLATE_ENV_DENYLIST: ReadonlySet<string> = new Set([
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_APP_ID",
  "SLACK_CLIENT_ID",
  "SLACK_CLIENT_SECRET",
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
