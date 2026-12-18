/**
 * admin/src/agent-mcp-server-contract.ts
 * The MCP server contract: transports, input/view/wire/resolved types,
 * validation and the admin read serializer. Pure: no database client import,
 * so the admin UI, OpenAPI and agents-api graphs load it without Prisma.
 * The Prisma-backed service lives in agent-mcp-servers.ts.
 */

import { UnprocessableEntityError } from "./errors.ts";
import {
  type McpBuiltinKind,
  SLACK_BUILTIN_NAME,
  type SlackBuiltinSettings,
  validateSlackSettings,
  validateSlackToolAllowlist,
} from "./mcp-builtin-slack.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const MCP_TRANSPORTS = ["stdio", "http", "builtin"] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

/** Value shown in place of every credential value on a read. */
export const MASKED_CREDENTIAL: string = "***";

export interface CreateAgentMcpServerInput {
  name: string;
  transport: McpTransport;
  command?: string | null;
  args?: string[];
  url?: string | null;
  toolAllowlist?: string[];
  enabled?: boolean;
  /** Write-only: encrypted before it is stored. */
  credentials?: Record<string, string>;
  /** Free text: the account the server connects as (e.g. a bot name). */
  identityLabel?: string | null;
  /** Built-in kind; required for (and only allowed with) the builtin transport. */
  builtin?: McpBuiltinKind;
  /** Non-secret settings of a built-in entry; omitted fields take defaults. */
  settings?: Partial<SlackBuiltinSettings>;
}

/**
 * Partial update. Omitted fields are unchanged. `credentials` replaces the
 * whole stored set (write-only rotation); an empty object clears it.
 */
export type UpdateAgentMcpServerInput = Partial<CreateAgentMcpServerInput>;

/** Validated, normalized server fields. */
export interface ValidatedMcpServer {
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  toolAllowlist: string[];
  enabled: boolean;
  credentials: Record<string, string>;
  identityLabel: string | null;
  /** Present only for a built-in entry. */
  builtin?: McpBuiltinKind;
  settings?: SlackBuiltinSettings;
}

interface AgentMcpServerRow {
  id: string;
  agentId: string;
  name: string;
  transport: string;
  command: string | null;
  args: string[];
  url: string | null;
  toolAllowlist: string[];
  enabled: boolean;
  credentialsEncrypted: string | null;
  credentialKeys: string[];
  authorizedBy: string | null;
  identityLabel: string | null;
  builtin?: string | null;
  settings?: unknown;
  /** CFGUX-10.3: "template" | "custom". */
  source?: string;
  /** MCP-OAUTH-1.1: "header" (default) | "none" | "oauth". */
  authType?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * CFGUX-10.3: where a server row comes from. `template` rows are tracked by
 * the template reconcile; `custom` rows (the default) are never modified by it.
 */
export type McpServerRowSource = "template" | "custom";

/** How the proxy authenticates to a server (the row's authType column). */
export type McpServerAuthType = "none" | "header" | "oauth";

/** Read shape: metadata plus credential names. Never carries values. */
export interface AgentMcpServerView {
  id: string;
  agentId: string;
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  toolAllowlist: string[];
  enabled: boolean;
  credentialKeys: string[];
  authorizedBy: string | null;
  identityLabel: string | null;
  builtin?: McpBuiltinKind | null;
  settings?: SlackBuiltinSettings | null;
  /** CFGUX-10.3: optional so the exported shape stays additive. */
  source?: McpServerRowSource;
  /** CFGUX-10.4: the row's auth type; optional so the shape stays additive. */
  authType?: McpServerAuthType;
  createdAt: Date;
  updatedAt: Date;
}

/** Wire shape of an admin read: credential values are masked. */
export interface AgentMcpServerWire {
  id: string;
  agentId: string;
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  toolAllowlist: string[];
  enabled: boolean;
  credentials: Record<string, string>;
  authorizedBy: string | null;
  identityLabel: string | null;
  builtin?: McpBuiltinKind | null;
  settings?: SlackBuiltinSettings | null;
  /** CFGUX-10.3: optional so the exported shape stays additive. */
  source?: McpServerRowSource;
  createdAt: string;
  updatedAt: string;
}

/** Decrypted server for the runtime proxy. Never log. */
export interface AgentMcpServerResolved {
  id: string;
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  toolAllowlist: string[];
  credentials: Record<string, string>;
  /** Built-in entries only: the kind and its non-secret settings. */
  builtin?: McpBuiltinKind;
  settings?: SlackBuiltinSettings;
}

// ─── Validation ───────────────────────────────────────────────────────────────

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function fail(message: string): never {
  throw new UnprocessableEntityError(message);
}

function nonEmpty(value: string | null | undefined): string | null {
  const v = value?.trim();
  return v ? v : null;
}

function validateUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return fail("url must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail("url must be a valid http(s) URL");
  }
  if (parsed.username || parsed.password) {
    fail("url must not embed credentials; use credentials instead");
  }
  return parsed.toString();
}

function validateStrings(field: string, value: unknown): string[] {
  if (!Array.isArray(value)) return fail(`${field} must be an array`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") {
      fail(`${field} entries must be non-empty strings`);
    }
    const v = (item as string).trim();
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

function validateCredentials(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail("credentials must be an object of strings");
  }
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value)) {
    if (key.trim() === "" || key.includes("=")) {
      fail("credential names must be non-empty and must not contain '='");
    }
    // Message names the credential, never its value.
    if (typeof v !== "string") fail(`credential ${key} must be a string`);
    out[key] = v as string;
  }
  return out;
}

const IDENTITY_LABEL_MAX = 200;

function validateIdentityLabel(
  value: string | null | undefined,
): string | null {
  const v = nonEmpty(value);
  if (v && v.length > IDENTITY_LABEL_MAX) {
    fail(`identityLabel must be at most ${IDENTITY_LABEL_MAX} characters`);
  }
  return v;
}

function validateBuiltin(
  input: CreateAgentMcpServerInput,
  name: string,
  keepEmptyAllowlist: boolean,
): ValidatedMcpServer {
  if (input.builtin !== "slack") fail("builtin must be slack");
  if (name !== SLACK_BUILTIN_NAME) {
    fail(`name must be ${SLACK_BUILTIN_NAME} for the built-in Slack entry`);
  }
  if (
    nonEmpty(input.command) ||
    nonEmpty(input.url) ||
    (input.args !== undefined && input.args.length > 0)
  ) {
    fail("command, args and url are not allowed for the builtin transport");
  }
  if (input.credentials && Object.keys(input.credentials).length > 0) {
    fail("credentials are not allowed for the builtin transport");
  }
  return {
    name,
    transport: "builtin",
    command: null,
    args: [],
    url: null,
    toolAllowlist: validateSlackToolAllowlist(
      input.toolAllowlist === undefined
        ? []
        : validateStrings("toolAllowlist", input.toolAllowlist),
      keepEmptyAllowlist,
    ),
    enabled: input.enabled ?? true,
    credentials: {},
    identityLabel: validateIdentityLabel(input.identityLabel),
    builtin: "slack",
    settings: validateSlackSettings(input.settings ?? {}),
  };
}

/** Validates a full (create-shaped) server definition; throws 422. */
export function validateMcpServerInput(
  input: CreateAgentMcpServerInput,
  keepEmptyBuiltinAllowlist = false,
): ValidatedMcpServer {
  const name = input.name?.trim() ?? "";
  if (!NAME_RE.test(name)) {
    fail(
      "name must be 1-64 letters, digits, '-' or '_' and start with a letter or digit",
    );
  }
  if (!(MCP_TRANSPORTS as readonly string[]).includes(input.transport)) {
    fail("transport must be stdio, http or builtin");
  }
  if (input.transport !== "builtin") {
    if (input.builtin !== undefined || input.settings !== undefined) {
      fail("builtin and settings are only allowed for the builtin transport");
    }
  }
  const command = nonEmpty(input.command);
  const url = nonEmpty(input.url);
  const args =
    input.args === undefined ? [] : validateStrings("args", input.args);
  if (input.transport === "builtin")
    return validateBuiltin(input, name, keepEmptyBuiltinAllowlist);
  if (input.transport === "stdio") {
    if (!command) fail("command is required for the stdio transport");
    if (url) fail("url is not allowed for the stdio transport");
  } else {
    if (!url) fail("url is required for the http transport");
    if (command || args.length > 0) {
      fail("command and args are not allowed for the http transport");
    }
  }
  return {
    name,
    transport: input.transport,
    command,
    args,
    url: url ? validateUrl(url) : null,
    toolAllowlist:
      input.toolAllowlist === undefined
        ? []
        : validateStrings("toolAllowlist", input.toolAllowlist),
    enabled: input.enabled ?? true,
    credentials:
      input.credentials === undefined
        ? {}
        : validateCredentials(input.credentials),
    identityLabel: validateIdentityLabel(input.identityLabel),
  };
}

// ─── Serializers ──────────────────────────────────────────────────────────────

/** Row to read view. Drops the ciphertext. */
export function toAgentMcpServerView(
  row: AgentMcpServerRow,
): AgentMcpServerView {
  return {
    id: row.id,
    agentId: row.agentId,
    name: row.name,
    transport: row.transport as McpTransport,
    command: row.command,
    args: row.args,
    url: row.url,
    toolAllowlist: row.toolAllowlist,
    enabled: row.enabled,
    credentialKeys: row.credentialKeys,
    authorizedBy: row.authorizedBy,
    identityLabel: row.identityLabel,
    builtin: (row.builtin ?? null) as McpBuiltinKind | null,
    settings: row.builtin ? validateSlackSettings(row.settings ?? {}) : null,
    source: row.source === "template" ? "template" : "custom",
    authType:
      row.authType === "oauth" || row.authType === "none"
        ? row.authType
        : "header",
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Admin read serializer: picks declared fields only and masks credential values. */
export function serializeAgentMcpServer(
  view: AgentMcpServerView,
): AgentMcpServerWire {
  return {
    id: view.id,
    agentId: view.agentId,
    name: view.name,
    transport: view.transport,
    command: view.command,
    args: view.args,
    url: view.url,
    toolAllowlist: view.toolAllowlist,
    enabled: view.enabled,
    credentials: Object.fromEntries(
      view.credentialKeys.map((k) => [k, MASKED_CREDENTIAL]),
    ),
    authorizedBy: view.authorizedBy,
    identityLabel: view.identityLabel,
    builtin: view.builtin ?? null,
    settings: view.settings ?? null,
    source: view.source ?? "custom",
    createdAt: view.createdAt.toISOString(),
    updatedAt: view.updatedAt.toISOString(),
  };
}
