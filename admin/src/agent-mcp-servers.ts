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
import {
  type AgentMcpServerResolved,
  type AgentMcpServerView,
  type CreateAgentMcpServerInput,
  type McpServerStatusReportEntry,
  type McpTransport,
  toAgentMcpServerView,
  type UpdateAgentMcpServerInput,
  validateMcpServerInput,
  validateMcpServerStatusReport,
} from "./agent-mcp-server-contract.ts";
import { type Clock, SystemClock } from "./clock.ts";
import {
  ApiError,
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import {
  type McpBuiltinKind,
  validateSlackSettings,
} from "./mcp-builtin-slack.ts";
import type { McpOAuthTokenResolver } from "./mcp-oauth-token-resolver.ts";
import {
  failSecretRead,
  SecretDecryptError,
  type TokenCrypto,
} from "./token-crypto.ts";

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
    if (!agent) throw new UnprocessableEntityError("agent not found");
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

  /** All of the agent's servers, by name, with their backend status. Masked. */
  async list(agentId: string): Promise<AgentMcpServerView[]> {
    const rows = await this.prisma.agentMcpServer.findMany({
      where: { agentId },
      orderBy: { name: "asc" },
      include: { backendStatus: true },
    });
    return rows.map(toAgentMcpServerView);
  }

  /**
   * Stores the proxy's status report (MCP setup UX 2.1): each reported server
   * (matched by name) gets its state and advertised tool names; every other
   * server of the agent loses its status, since the proxy reports every
   * server it is trying to run. Unknown names are ignored. Returns how many
   * servers were updated. Stores names, states and tool names only.
   */
  async reportStatus(
    agentId: string,
    entries: readonly McpServerStatusReportEntry[],
  ): Promise<number> {
    const report = validateMcpServerStatusReport(entries);
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.agentMcpServer.findMany({
        where: { agentId, name: { in: report.map((e) => e.name) } },
        select: { id: true, name: true },
      });
      const idByName = new Map(rows.map((r) => [r.name, r.id]));
      const reported = report.filter((e) => idByName.has(e.name));
      await tx.agentMcpServerBackendStatus.deleteMany({
        where: {
          server: { agentId },
          serverId: {
            notIn: reported.map((e) => idByName.get(e.name) as string),
          },
        },
      });
      for (const e of reported) {
        const serverId = idByName.get(e.name) as string;
        const data = { state: e.state, tools: e.tools, reportedAt: now };
        await tx.agentMcpServerBackendStatus.upsert({
          where: { serverId },
          create: { serverId, ...data },
          update: data,
        });
      }
      return reported.length;
    });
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
    // CFGUX-10.3: an edit takes ownership; the template reconcile never
    // touches a custom row again. Setting only the identity label (as OAuth
    // sign-in does) is not a definition edit and keeps the source.
    const labelOnly = Object.entries(input).every(
      ([k, v]) => k === "identityLabel" || v === undefined,
    );
    if (!labelOnly) data.source = "custom";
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

  /**
   * Delete one server. Returns false when it did not exist for this agent.
   * CFGUX-10.3: a template-sourced server becomes a disabled custom tombstone
   * instead (credentials, OAuth connection and pending OAuth requests
   * cleared), so the template reconcile does not add it back.
   */
  async delete(agentId: string, id: string): Promise<boolean> {
    const [tombstoned] = await this.prisma.$transaction([
      this.prisma.agentMcpServer.updateMany({
        where: { id, agentId, source: "template" },
        data: {
          enabled: false,
          source: "custom",
          credentialsEncrypted: null,
          credentialKeys: [],
          updatedAt: this.clock.now(),
        },
      }),
      // Either way the server goes away (tombstoned here, or deleted below,
      // which cascades), so its OAuth state never outlives the delete.
      this.prisma.mcpOAuthConnection.deleteMany({
        where: {
          serverId: id,
          server: { agentId },
        },
      }),
      this.prisma.mcpOAuthRequest.deleteMany({
        where: {
          serverId: id,
          server: { agentId },
        },
      }),
    ]);
    if (tombstoned.count > 0) return true;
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
    } catch (err) {
      if (err instanceof SecretDecryptError) {
        failSecretRead(
          err,
          "AgentMcpServer",
          agentId,
          "failed to decrypt MCP server credentials",
        );
      }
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
