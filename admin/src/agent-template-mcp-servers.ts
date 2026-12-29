/**
 * admin/src/agent-template-mcp-servers.ts
 * CFGUX-10.3: the `mcpServer` template item kind. One item per server (key =
 * the server name, the same name an agent's AgentMcpServer row carries); the
 * payload is the server definition:
 *
 *   { transport, command, args, url, toolAllowlist, authType, enabled,
 *     credentials?, settings?, secretHeaders?, secretScope? }
 *
 * `secretHeaders` names secrets to send as headers, with `secretScope`
 * `shared` or `agent` (see agent-template-secrets.ts).
 *
 * Validation is the agent API's (validateMcpServerInput), plus the auth type:
 * `none` (no credentials), `header` (a static credential map: headers for
 * http, env for stdio) or `oauth` (http only, no credentials; the row is
 * created with no connection). A `builtin` item must be the Slack entry,
 * named `slack`, with its tool allowlist and settings and no command, URL or
 * credentials.
 *
 * Header credentials are sealed value by value with the same TokenCrypto as
 * secret env values, masked as "***" on every read, and opened only when the
 * reconcile copies them onto an agent row (re-encrypted there as the row's
 * JSON map). Messages name fields and credential names, never values.
 *
 * The reconcile pass (agent-template-reconcile.ts) classifies the agent's rows
 * with planTemplateMcpServers(): missing servers are created with source
 * `template`, template rows are updated in place, orphans deleted, custom rows
 * (admin edits and tombstones) never modified, and an enabled custom row that
 * already equals the template is adopted.
 */

import {
  type CreateAgentMcpServerInput,
  MASKED_CREDENTIAL,
  type McpSecretHeaderRef,
  type McpTransport,
  validateMcpServerInput,
} from "./agent-mcp-server-contract.ts";
import { UnprocessableEntityError } from "./errors.ts";
import {
  isTemplateSecretScope,
  type TemplateSecretScope,
} from "./agent-template-secrets.ts";
import type { SlackBuiltinSettings } from "./mcp-builtin-slack.ts";
import type { TokenCrypto } from "./token-crypto.ts";

/** How the proxy authenticates to a templated server. */
// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const MCP_TEMPLATE_AUTH_TYPES = ["none", "header", "oauth"] as const;
export type McpTemplateAuthType = (typeof MCP_TEMPLATE_AUTH_TYPES)[number];

/** A validated, normalized `mcpServer` payload (credentials in plaintext). */
export interface McpServerTemplatePayload {
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  toolAllowlist: string[];
  authType: McpTemplateAuthType;
  enabled: boolean;
  /** `header` only: credential name to value. */
  credentials?: Record<string, string>;
  /** `builtin` only: the Slack entry's non-secret settings. */
  settings?: SlackBuiltinSettings;
  /** http only: header name to the secret sent under it. */
  secretHeaders?: Record<string, McpSecretHeaderRef>;
  /** Set with secretHeaders. */
  secretScope?: TemplateSecretScope;
}

function fail(message: string): never {
  throw new UnprocessableEntityError(message);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Validates an `mcpServer` item (key = server name) with the agent API's
 * rules plus the auth type, and returns the normalized payload. A credential
 * sent as the mask "***" passes here; the template service resolves it
 * against the stored item. Throws UnprocessableEntityError (422).
 */
export function normalizeMcpServerTemplateItem(
  key: string,
  payload: Record<string, unknown>,
): McpServerTemplatePayload {
  const transport = payload.transport as McpTransport;
  const builtin = transport === "builtin";
  const input: CreateAgentMcpServerInput = {
    name: key,
    transport,
    ...(payload.command !== undefined
      ? { command: payload.command as string | null }
      : {}),
    ...(payload.args !== undefined ? { args: payload.args as string[] } : {}),
    ...(payload.url !== undefined ? { url: payload.url as string | null } : {}),
    ...(payload.toolAllowlist !== undefined
      ? { toolAllowlist: payload.toolAllowlist as string[] }
      : {}),
    ...(payload.enabled !== undefined
      ? { enabled: payload.enabled as boolean }
      : {}),
    ...(payload.credentials !== undefined
      ? { credentials: payload.credentials as Record<string, string> }
      : {}),
    ...(payload.secretHeaders !== undefined
      ? {
          secretHeaders: payload.secretHeaders as Record<
            string,
            McpSecretHeaderRef
          >,
        }
      : {}),
    ...(builtin
      ? {
          builtin: "slack",
          settings: (payload.settings ?? {}) as Partial<SlackBuiltinSettings>,
        }
      : payload.settings !== undefined
        ? { settings: payload.settings as Partial<SlackBuiltinSettings> }
        : {}),
  };
  const v = validateMcpServerInput(input);
  const names = Object.keys(v.credentials);
  const requested = payload.authType as McpTemplateAuthType | undefined;
  if (
    requested !== undefined &&
    !(MCP_TEMPLATE_AUTH_TYPES as readonly string[]).includes(requested)
  ) {
    fail("authType must be none, header or oauth");
  }
  const authType: McpTemplateAuthType =
    requested ??
    (!builtin && (names.length > 0 || v.secretHeaders) ? "header" : "none");
  if (builtin && authType !== "none") {
    fail("authType must be none for the builtin transport");
  }
  if (authType === "oauth" && v.transport !== "http") {
    fail("authType oauth is only allowed for the http transport");
  }
  if (authType !== "header" && names.length > 0) {
    fail("credentials are only allowed with authType header");
  }
  if (v.secretHeaders) {
    if (authType === "none") {
      fail("secretHeaders are not allowed with authType none");
    }
    if (!isTemplateSecretScope(payload.secretScope)) {
      fail(`mcpServer ${key}: secretHeaders need secretScope shared or agent`);
    }
  } else if (payload.secretScope !== undefined) {
    fail("secretScope is only allowed with secretHeaders");
  }
  return {
    transport: v.transport,
    command: v.command,
    args: v.args,
    url: v.url,
    toolAllowlist: v.toolAllowlist,
    authType,
    enabled: v.enabled,
    ...(authType === "header" ? { credentials: v.credentials } : {}),
    ...(v.settings ? { settings: v.settings } : {}),
    ...(v.secretHeaders
      ? {
          secretHeaders: v.secretHeaders,
          secretScope: payload.secretScope as TemplateSecretScope,
        }
      : {}),
  };
}

/** Each credential value encrypted (the stored form). */
export function sealMcpCredentials(
  credentials: Record<string, string>,
  crypto: TokenCrypto,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(credentials).map(([k, v]) => [k, crypto.encrypt(v)]),
  );
}

/** Each credential value decrypted. */
export function openMcpCredentials(
  credentials: Record<string, unknown>,
  crypto: TokenCrypto,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(credentials)
      .filter((e): e is [string, string] => typeof e[1] === "string")
      .map(([k, v]) => [k, crypto.decrypt(v)]),
  );
}

/** The payload with every credential value replaced by the mask. */
export function maskMcpServerPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (!isRecord(payload.credentials)) return payload;
  return {
    ...payload,
    credentials: Object.fromEntries(
      Object.keys(payload.credentials).map((k) => [k, MASKED_CREDENTIAL]),
    ),
  };
}

/**
 * The sealed credentials to store: values sent as the mask keep the stored
 * (still sealed) value of the same name from `prior`; every other value is
 * encrypted. 422 for a masked name with nothing stored, naming the item and
 * credential, never a value.
 */
export function sealMcpCredentialsKeepingMasked(
  key: string,
  credentials: Record<string, string>,
  prior: unknown,
  crypto: TokenCrypto,
): Record<string, string> {
  const stored =
    isRecord(prior) && isRecord(prior.credentials) ? prior.credentials : {};
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(credentials)) {
    if (value === MASKED_CREDENTIAL) {
      const kept = stored[name];
      if (typeof kept !== "string") {
        fail(
          `mcpServer ${key}: "${MASKED_CREDENTIAL}" is the mask for an existing credential ${name}; send the real value`,
        );
      }
      out[name] = kept;
    } else {
      out[name] = crypto.encrypt(value);
    }
  }
  return out;
}

// ─── Row classification (the reconcile pass) ─────────────────────────────────

/** The AgentMcpServer row fields a template item sets. */
export interface McpServerRowFields {
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  toolAllowlist: string[];
  enabled: boolean;
  authType: McpTemplateAuthType;
  builtin: "slack" | null;
  settings: SlackBuiltinSettings | null;
  /** Plaintext credential map; empty unless authType is header. */
  credentials: Record<string, string>;
  /** Present only when the server references a secret. */
  secretHeaders?: Record<string, McpSecretHeaderRef>;
  /** The owner's approval of shared references' destination. */
  secretApproval?: string | null;
}

/** One existing row, with its credentials decrypted. */
export interface McpServerRowState extends McpServerRowFields {
  id: string;
  name: string;
  source: string;
  /** False when the stored credentials could not be decrypted (`credentials` is then empty). */
  credentialsReadable: boolean;
  /**
   * True when the row has a stored OAuth connection. A connected `oauth` row
   * keeps its authType through the reconcile (OAuth sign-in sets it on the row).
   */
  oauthConnected?: boolean;
  /** True when the row references secrets; such a row is never adopted. */
  hasSecretHeaders?: boolean;
}

/** The row a template payload wants (from an opened, normalized payload). */
export function mcpServerRowFieldsOf(
  payload: Record<string, unknown>,
): McpServerRowFields {
  const p = payload as unknown as McpServerTemplatePayload;
  const builtin = p.transport === "builtin";
  return {
    transport: p.transport,
    command: p.command ?? null,
    args: p.args ?? [],
    url: p.url ?? null,
    toolAllowlist: p.toolAllowlist ?? [],
    enabled: p.enabled !== false,
    authType: p.authType ?? "none",
    builtin: builtin ? "slack" : null,
    settings: builtin ? (p.settings ?? null) : null,
    credentials:
      p.authType === "header" && isRecord(p.credentials)
        ? (p.credentials as Record<string, string>)
        : {},
    ...(p.secretHeaders ? { secretHeaders: p.secretHeaders } : {}),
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

/** True when the row's definition (everything but `enabled`) matches. */
function sameDefinition(
  row: McpServerRowState,
  want: McpServerRowFields,
  strictAuth: boolean,
): boolean {
  if (
    row.transport !== want.transport ||
    row.command !== want.command ||
    row.url !== want.url ||
    !same(row.args, want.args) ||
    !same(row.toolAllowlist, want.toolAllowlist) ||
    (row.builtin ?? null) !== want.builtin ||
    !same(row.settings ?? null, want.settings) ||
    !same(row.secretHeaders ?? null, want.secretHeaders ?? null)
  ) {
    return false;
  }
  if (!row.credentialsReadable || !same(row.credentials, want.credentials)) {
    return false;
  }
  if (want.builtin) return true;
  if (strictAuth) return row.authType === want.authType;
  // Adoption: `none` and a `header` row with no credentials authenticate the
  // same way (the agent API writes `header` by default).
  const oauth = (t: string) => t === "oauth";
  return oauth(row.authType) === oauth(want.authType);
}

/** What the reconcile does with the agent's MCP server rows. */
export interface TemplateMcpServerPlan {
  /** Template servers with no row: created with source template. */
  create: { name: string; want: McpServerRowFields }[];
  /** Template rows that differ from the template: updated in place. */
  update: { id: string; name: string; want: McpServerRowFields }[];
  /** Enabled custom rows equal to the template: become source template. */
  adopt: { id: string; name: string }[];
  /** Template rows whose name no layer defines any more: deleted. */
  remove: { id: string; name: string }[];
  /** Custom rows (overrides and tombstones) for template names: never touched. */
  leftAlone: string[];
}

export interface PlanTemplateMcpServersOptions {
  /** The merged template's servers, name to wanted row fields. */
  template: ReadonlyMap<string, McpServerRowFields>;
  rows: readonly McpServerRowState[];
  /**
   * Template names whose item is skipped: its stored payload failed validation
   * or names a secret the agent cannot receive. Their rows are left alone
   * (never removed as orphans).
   */
  invalid?: ReadonlySet<string>;
}

/** Classifies the agent's rows against the template (pure). */
export function planTemplateMcpServers(
  opts: PlanTemplateMcpServersOptions,
): TemplateMcpServerPlan {
  const plan: TemplateMcpServerPlan = {
    create: [],
    update: [],
    adopt: [],
    remove: [],
    leftAlone: [],
  };
  const byName = new Map(opts.rows.map((r) => [r.name, r]));
  for (const [name, want] of opts.template) {
    const row = byName.get(name);
    if (!row) {
      plan.create.push({ name, want });
    } else if (row.source === "template") {
      // OAuth sign-in sets authType oauth on the row; while the connection
      // exists the reconcile keeps it, so the bearer token stays in use.
      const wantRow: McpServerRowFields =
        row.oauthConnected && row.authType === "oauth" && !want.builtin
          ? { ...want, authType: "oauth" }
          : want;
      if (
        row.enabled !== wantRow.enabled ||
        !sameDefinition(row, wantRow, true) ||
        (row.secretApproval ?? null) !== (wantRow.secretApproval ?? null)
      ) {
        plan.update.push({ id: row.id, name, want: wantRow });
      }
    } else if (
      row.enabled &&
      want.enabled &&
      // Adopted rows follow later template edits, which would move where the
      // referenced secrets are sent.
      !row.hasSecretHeaders &&
      sameDefinition(row, want, false)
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
      !opts.invalid?.has(row.name)
    ) {
      plan.remove.push({ id: row.id, name: row.name });
    }
  }
  return plan;
}
