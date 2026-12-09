/**
 * admin/src/agent-mcp-servers.ts
 * AgentMcpServerService — the MCP servers an agent's proxy connects to.
 *
 * Credentials (env for stdio, headers for http) are stored as one JSON object
 * encrypted with the same TokenCrypto (AES-256-GCM via
 * SHIPWRIGHT_ENCRYPTION_KEY) as AgentEnvService. Reads carry only the
 * credential names with masked values; only listResolved() decrypts, for the
 * runtime-only resolved endpoint. Credential values never appear in an error
 * message or log line: validation messages name fields, never values.
 */

import { Prisma, type PrismaClient } from "../prisma/client/client.ts";
import { type Clock, SystemClock } from "./clock.ts";
import {
  ApiError,
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import {
  type McpBuiltinKind,
  SLACK_BUILTIN_NAME,
  type SlackBuiltinSettings,
  validateSlackSettings,
  validateSlackToolAllowlist,
} from "./mcp-builtin-slack.ts";
import type { McpOAuthTokenResolver } from "./mcp-oauth-token-resolver.ts";
import type { TokenCrypto } from "./token-crypto.ts";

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
  createdAt: Date;
  updatedAt: Date;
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
  authorizedBy: string | null;
  identityLabel: string | null;
  builtin?: McpBuiltinKind | null;
  settings?: SlackBuiltinSettings | null;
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
    createdAt: view.createdAt.toISOString(),
    updatedAt: view.updatedAt.toISOString(),
  };
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "P2002"
  );
}

// ─── Service ──────────────────────────────────────────────────────────────────

export class AgentMcpServerService {
  constructor(
    private prisma: PrismaClient,
    private crypto: TokenCrypto,
    private clock: Clock = SystemClock(),
    private oauthTokens?: McpOAuthTokenResolver,
  ) {}

  private encryptCredentials(credentials: Record<string, string>): {
    credentialsEncrypted: string | null;
    credentialKeys: string[];
  } {
    const keys = Object.keys(credentials);
    return {
      credentialsEncrypted:
        keys.length > 0
          ? this.crypto.encrypt(JSON.stringify(credentials))
          : null,
      credentialKeys: keys,
    };
  }

  /** Create a server. 409 when the agent already has this name. */
  async create(
    agentId: string,
    input: CreateAgentMcpServerInput,
    authorizedBy: string | null = null,
  ): Promise<AgentMcpServerView> {
    const v = validateMcpServerInput(input);
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { id: true },
    });
    if (!agent) fail("agent not found");
    const now = this.clock.now();
    try {
      const row = await this.prisma.agentMcpServer.create({
        data: {
          agentId,
          name: v.name,
          transport: v.transport,
          command: v.command,
          args: v.args,
          url: v.url,
          toolAllowlist: v.toolAllowlist,
          enabled: v.enabled,
          ...this.encryptCredentials(v.credentials),
          authorizedBy,
          identityLabel: v.identityLabel,
          ...(v.builtin
            ? { builtin: v.builtin, settings: { ...v.settings } }
            : {}),
          createdAt: now,
          updatedAt: now,
        },
      });
      return toAgentMcpServerView(row);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError(
          `agent already has an MCP server named ${v.name}; update it instead`,
        );
      }
      throw err;
    }
  }

  /** Records who completed an OAuth sign-in for the server. */
  async markAuthorized(
    agentId: string,
    id: string,
    authorizedBy: string,
  ): Promise<void> {
    const result = await this.prisma.agentMcpServer.updateMany({
      where: { id, agentId },
      data: { authorizedBy, updatedAt: this.clock.now() },
    });
    if (result.count === 0) throw new NotFoundError("MCP server not found");
  }

  /** All of the agent's servers, by name. Masked. */
  async list(agentId: string): Promise<AgentMcpServerView[]> {
    const rows = await this.prisma.agentMcpServer.findMany({
      where: { agentId },
      orderBy: { name: "asc" },
    });
    return rows.map(toAgentMcpServerView);
  }

  /** Partial update. 404 when the server does not exist for this agent. */
  async update(
    agentId: string,
    id: string,
    input: UpdateAgentMcpServerInput,
    authorizedBy: string | null = null,
  ): Promise<AgentMcpServerView> {
    const existing = await this.prisma.agentMcpServer.findFirst({
      where: { id, agentId },
    });
    if (!existing) throw new NotFoundError("MCP server not found");
    // Re-validate the merged definition so a transport switch stays consistent.
    const effectiveTransport =
      input.transport ?? (existing.transport as McpTransport);
    const merged = validateMcpServerInput(
      {
        name: input.name ?? existing.name,
        transport: input.transport ?? (existing.transport as McpTransport),
        command: input.command !== undefined ? input.command : existing.command,
        args: input.args ?? existing.args,
        url: input.url !== undefined ? input.url : existing.url,
        toolAllowlist: input.toolAllowlist ?? existing.toolAllowlist,
        enabled: input.enabled ?? existing.enabled,
        credentials: input.credentials ?? {},
        identityLabel:
          input.identityLabel !== undefined
            ? input.identityLabel
            : existing.identityLabel,
        ...(effectiveTransport === "builtin"
          ? {
              builtin: input.builtin ?? (existing.builtin as McpBuiltinKind),
              settings: input.settings ?? existing.settings ?? {},
            }
          : { builtin: input.builtin, settings: input.settings }),
      } as CreateAgentMcpServerInput,
      // An existing built-in entry's untouched empty allowlist stays valid.
      input.toolAllowlist === undefined && existing.transport === "builtin",
    );
    const data: Prisma.AgentMcpServerUpdateManyMutationInput = {
      name: merged.name,
      transport: merged.transport,
      command: merged.command,
      args: merged.args,
      url: merged.url,
      toolAllowlist: merged.toolAllowlist,
      enabled: merged.enabled,
      identityLabel: merged.identityLabel,
      builtin: merged.builtin ?? null,
      settings: merged.settings ? { ...merged.settings } : Prisma.DbNull,
      updatedAt: this.clock.now(),
    };
    if (merged.transport === "builtin") {
      // A built-in entry stores no credentials: clear any left over from a
      // stdio/http entry switched to builtin.
      Object.assign(data, this.encryptCredentials({}));
    } else if (input.credentials !== undefined) {
      Object.assign(data, this.encryptCredentials(merged.credentials));
      // Replacing the credentials re-authorizes the connection.
      if (authorizedBy) data.authorizedBy = authorizedBy;
    }
    try {
      const result = await this.prisma.agentMcpServer.updateMany({
        where: { id, agentId },
        data,
      });
      if (result.count === 0) throw new NotFoundError("MCP server not found");
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError(
          `agent already has an MCP server named ${merged.name}`,
        );
      }
      throw err;
    }
    const row = await this.prisma.agentMcpServer.findFirst({
      where: { id, agentId },
    });
    if (!row) throw new NotFoundError("MCP server not found");
    return toAgentMcpServerView(row);
  }

  /** Delete one server. Returns false when it did not exist for this agent. */
  async delete(agentId: string, id: string): Promise<boolean> {
    const result = await this.prisma.agentMcpServer.deleteMany({
      where: { id, agentId },
    });
    return result.count > 0;
  }

  /**
   * The agent's enabled servers with decrypted credentials, for the
   * runtime-only resolved endpoint. Throws a generic 500 (no ciphertext, no
   * values) when a row cannot be decrypted.
   */
  async listResolved(agentId: string): Promise<AgentMcpServerResolved[]> {
    const rows = await this.prisma.agentMcpServer.findMany({
      where: { agentId, enabled: true },
      orderBy: { name: "asc" },
    });
    try {
      return await Promise.all(
        rows.map(async (row) => ({
          id: row.id,
          name: row.name,
          transport: row.transport as McpTransport,
          command: row.command,
          args: row.args,
          url: row.url,
          toolAllowlist: row.toolAllowlist,
          ...(row.builtin
            ? {
                builtin: row.builtin as McpBuiltinKind,
                settings: validateSlackSettings(row.settings ?? {}),
              }
            : {}),
          credentials: row.builtin
            ? {}
            : row.authType === "oauth"
              ? await this.resolveOAuthCredentials(row.id, row.url)
              : row.credentialsEncrypted
                ? (JSON.parse(
                    this.crypto.decrypt(row.credentialsEncrypted),
                  ) as Record<string, string>)
                : {},
        })),
      );
    } catch {
      throw new ApiError(500, "failed to decrypt MCP server credentials");
    }
  }

  /** Authorization header only; empty when there is no usable token. */
  private async resolveOAuthCredentials(
    serverId: string,
    url: string | null,
  ): Promise<Record<string, string>> {
    if (!this.oauthTokens) return {};
    const token = await this.oauthTokens.resolveAccessToken({
      serverId,
      fallbackResource: url,
    });
    return token ? { Authorization: `Bearer ${token}` } : {};
  }
}
