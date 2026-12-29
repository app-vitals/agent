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
import { validateSecretName } from "./secret-store.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const MCP_TRANSPORTS = ["stdio", "http", "builtin"] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

/** Value shown in place of every credential value on a read. */
export const MASKED_CREDENTIAL: string = "***";

/** A header whose value is one of the agent's secrets. Names only. */
export interface McpSecretHeaderRef {
  /** The secret's name. */
  secret: string;
  /** Auth scheme sent before the value, e.g. `Bearer`. */
  scheme?: string;
}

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
  /** http only: header name to the secret sent under it. */
  secretHeaders?: Record<string, McpSecretHeaderRef>;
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
 * `secretHeaders` replaces the whole set of references the same way.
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
  /** Present only when the server references a secret. */
  secretHeaders?: Record<string, McpSecretHeaderRef>;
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
  secretHeaders?: unknown;
  authorizedBy: string | null;
  identityLabel: string | null;
  builtin?: string | null;
  settings?: unknown;
  /** CFGUX-10.3: "template" | "custom". */
  source?: string;
  /** MCP-OAUTH-1.1: "header" (default) | "none" | "oauth". */
  authType?: string;
  /** MCP setup UX 2.1: the related status row, when loaded. */
  backendStatus?: AgentMcpServerBackendStatusRow | null;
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

// ─── Backend status (MCP setup UX 2.1) ────────────────────────────────────────

// biome-ignore lint/plugin: literal type kept on purpose: McpServerBackendState derives from it.
export const MCP_SERVER_BACKEND_STATES = [
  "connected",
  "zero_tools",
  "failed",
  "needs_reconnect",
] as const;
/**
 * A server's state as the agent's MCP proxy last reported it. `connected`:
 * exposes at least one allowlisted tool. `zero_tools`: connected, but no
 * advertised tool is allowlisted (a blank allowlist exposes none). `failed`:
 * connecting or listing tools failed. `needs_reconnect`: the server answered
 * 401 and re-resolving did not help.
 */
export type McpServerBackendState = (typeof MCP_SERVER_BACKEND_STATES)[number];

/** Most tool names stored per server. */
export const MAX_REPORTED_MCP_TOOLS: number = 500;

/** MCP tool names: the spec's charset, bounded. */
const REPORTED_TOOL_RE = /^[A-Za-z0-9_.-]{1,128}$/;

/** One server's entry in a runtime status report. Names only. */
export interface McpServerStatusReportEntry {
  name: string;
  state: McpServerBackendState;
  /** Tool names the server advertises, before the allowlist filter. */
  tools: string[];
}

/** The stored status of one server. Never carries a setting or credential. */
export interface AgentMcpServerBackendStatus {
  state: McpServerBackendState;
  /** Advertised tool names (empty unless connected or zero_tools). */
  tools: string[];
  reportedAt: Date;
}

/** Wire shape of AgentMcpServerBackendStatus. */
export interface AgentMcpServerBackendStatusWire {
  state: McpServerBackendState;
  tools: string[];
  reportedAt: string;
}

interface AgentMcpServerBackendStatusRow {
  state: string;
  tools: string[];
  reportedAt: Date;
}

function isBackendState(value: unknown): value is McpServerBackendState {
  return (MCP_SERVER_BACKEND_STATES as readonly unknown[]).includes(value);
}

/**
 * Validates a runtime status report (422 on an unknown state or an invalid
 * server name; messages never echo values). Tool names that are not well
 * formed are dropped, duplicates removed and the list capped; a server that
 * is not connected keeps no tools. A repeated server name keeps the first.
 */
export function validateMcpServerStatusReport(
  entries: readonly McpServerStatusReportEntry[],
): McpServerStatusReportEntry[] {
  const out: McpServerStatusReportEntry[] = [];
  const seen = new Set<string>();
  entries.forEach((e, i) => {
    if (typeof e?.name !== "string" || !NAME_RE.test(e.name)) {
      fail(`servers[${i}].name is not a valid server name`);
    }
    if (!isBackendState(e.state)) {
      fail(
        `servers[${i}].state must be one of ${MCP_SERVER_BACKEND_STATES.join(", ")}`,
      );
    }
    if (seen.has(e.name)) return;
    seen.add(e.name);
    const connected = e.state === "connected" || e.state === "zero_tools";
    const tools =
      connected && Array.isArray(e.tools)
        ? [
            ...new Set(
              e.tools.filter(
                (t): t is string =>
                  typeof t === "string" && REPORTED_TOOL_RE.test(t),
              ),
            ),
          ].slice(0, MAX_REPORTED_MCP_TOOLS)
        : [];
    out.push({ name: e.name, state: e.state, tools });
  });
  return out;
}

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
  /** Referenced secrets by header name; absent when there are none. */
  secretHeaders?: Record<string, McpSecretHeaderRef>;
  authorizedBy: string | null;
  identityLabel: string | null;
  builtin?: McpBuiltinKind | null;
  settings?: SlackBuiltinSettings | null;
  /** CFGUX-10.3: optional so the exported shape stays additive. */
  source?: McpServerRowSource;
  /** CFGUX-10.4: the row's auth type; optional so the shape stays additive. */
  authType?: McpServerAuthType;
  /**
   * MCP setup UX 2.1: the proxy's last report for this server; null when
   * none (never reported, disabled, or not loaded). Optional (additive).
   */
  backendStatus?: AgentMcpServerBackendStatus | null;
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
  /** See AgentMcpServerView.secretHeaders. */
  secretHeaders?: Record<string, McpSecretHeaderRef>;
  authorizedBy: string | null;
  identityLabel: string | null;
  builtin?: McpBuiltinKind | null;
  settings?: SlackBuiltinSettings | null;
  /** CFGUX-10.3: optional so the exported shape stays additive. */
  source?: McpServerRowSource;
  /** MCP setup UX 2.1: see AgentMcpServerView.backendStatus. */
  backendStatus?: AgentMcpServerBackendStatusWire | null;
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

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
/** The auth scheme word a secret header may put before its secret. */
export const AUTH_SCHEME_RE: RegExp = /^[A-Za-z][A-Za-z0-9._-]{0,31}$/;
const SECRET_HEADERS_MAX = 20;

function validateSecretHeaders(
  value: unknown,
): Record<string, McpSecretHeaderRef> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail("secretHeaders must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > SECRET_HEADERS_MAX) {
    fail(`secretHeaders takes at most ${SECRET_HEADERS_MAX} headers`);
  }
  const seen = new Set<string>();
  const out: Record<string, McpSecretHeaderRef> = {};
  for (const [header, ref] of entries) {
    if (!HEADER_NAME_RE.test(header)) {
      fail("secretHeaders names must be HTTP header names");
    }
    if (seen.has(header.toLowerCase())) {
      fail(`secretHeaders names ${header} twice`);
    }
    seen.add(header.toLowerCase());
    if (typeof ref !== "object" || ref === null || Array.isArray(ref)) {
      fail(`secretHeaders.${header} must be an object`);
    }
    const { secret, scheme, ...rest } = ref as Record<string, unknown>;
    if (Object.keys(rest).length > 0) {
      fail(`secretHeaders.${header} takes only secret and scheme`);
    }
    if (
      scheme !== undefined &&
      (typeof scheme !== "string" || !AUTH_SCHEME_RE.test(scheme))
    ) {
      fail(`secretHeaders.${header}.scheme must be an auth scheme word`);
    }
    out[header] = {
      secret: validateSecretName(secret),
      ...(scheme === undefined ? {} : { scheme: scheme as string }),
    };
  }
  return out;
}

/** 422 when a header is both a stored credential and a secret reference. */
export function assertNoSecretHeaderClash(
  secretHeaders: Record<string, McpSecretHeaderRef>,
  credentialNames: readonly string[],
): void {
  const taken = new Set(credentialNames.map((n) => n.toLowerCase()));
  for (const header of Object.keys(secretHeaders)) {
    if (taken.has(header.toLowerCase())) {
      fail(`header ${header} is in both credentials and secretHeaders`);
    }
  }
}

/** The stored references of a row; empty for none. */
export function storedSecretHeaders(
  raw: unknown,
): Record<string, McpSecretHeaderRef> {
  return raw === null || raw === undefined ? {} : validateSecretHeaders(raw);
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
  if (input.secretHeaders && Object.keys(input.secretHeaders).length > 0) {
    fail("secretHeaders are only allowed for the http transport");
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
  const credentials =
    input.credentials === undefined
      ? {}
      : validateCredentials(input.credentials);
  const secretHeaders =
    input.secretHeaders === undefined
      ? {}
      : validateSecretHeaders(input.secretHeaders);
  const hasSecretHeaders = Object.keys(secretHeaders).length > 0;
  if (hasSecretHeaders && input.transport !== "http") {
    fail("secretHeaders are only allowed for the http transport");
  }
  assertNoSecretHeaderClash(secretHeaders, Object.keys(credentials));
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
    credentials,
    ...(hasSecretHeaders ? { secretHeaders } : {}),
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
    ...(row.secretHeaders
      ? { secretHeaders: storedSecretHeaders(row.secretHeaders) }
      : {}),
    authorizedBy: row.authorizedBy,
    identityLabel: row.identityLabel,
    builtin: (row.builtin ?? null) as McpBuiltinKind | null,
    settings: row.builtin ? validateSlackSettings(row.settings ?? {}) : null,
    source: row.source === "template" ? "template" : "custom",
    authType:
      row.authType === "oauth" || row.authType === "none"
        ? row.authType
        : "header",
    backendStatus:
      row.enabled &&
      row.backendStatus &&
      isBackendState(row.backendStatus.state)
        ? {
            state: row.backendStatus.state,
            tools: [...row.backendStatus.tools],
            reportedAt: row.backendStatus.reportedAt,
          }
        : null,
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
    ...(view.secretHeaders ? { secretHeaders: view.secretHeaders } : {}),
    authorizedBy: view.authorizedBy,
    identityLabel: view.identityLabel,
    builtin: view.builtin ?? null,
    settings: view.settings ?? null,
    source: view.source ?? "custom",
    backendStatus: view.backendStatus
      ? {
          state: view.backendStatus.state,
          tools: [...view.backendStatus.tools],
          reportedAt: view.backendStatus.reportedAt.toISOString(),
        }
      : null,
    createdAt: view.createdAt.toISOString(),
    updatedAt: view.updatedAt.toISOString(),
  };
}
