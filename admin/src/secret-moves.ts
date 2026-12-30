/**
 * admin/src/secret-moves.ts
 * Moves an agent's old credential copies (an env var, a credential route
 * literal, a stored MCP header) into the secret store on the server, so no one
 * has to read a value to upgrade (docs/upgrade-secrets-and-connections.md).
 *
 * A move is reversible until it is discarded:
 *
 * - `move` creates (or reuses an identical) secret, points the use at it and
 *   keeps the old copy, unused: the env row is disabled, the route keeps its
 *   literal under a `secret:NAME` source, the MCP server keeps its credential
 *   under a header it now takes from the secret.
 * - `rollback` goes back to the old copy.
 * - `discard` removes it, once the secret can be delivered.
 *
 * Names in the runtime credential record have no secret form: `move` copies an
 * env-only value into the record and `discard` removes a duplicate env copy,
 * leaving the record entry.
 *
 * Who may do what: env vars, anyone who configures the agent (the agent is
 * already given the value). Route literals and MCP headers, which the agent is
 * not given, and anything involving an account secret: an admin or the account
 * owner. No value or ciphertext is returned, logged or put in an error, and
 * values are only compared in constant time.
 */

import { Prisma, type PrismaClient } from "../prisma/client/client.ts";
import {
  type CredentialRoutePolicy,
  routeSecretFingerprint,
} from "./agent-credential-routes.ts";
import { isCredentialLikeKey } from "./agent-envs.ts";
import {
  AUTH_SCHEME_RE,
  type McpSecretHeaderRef,
  storedSecretHeaders,
} from "./agent-mcp-server-contract.ts";
import { mcpSecretFingerprint } from "./agent-mcp-servers.ts";
import {
  type AgentRuntimeCredentialService,
  isRuntimeCredentialName,
  PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES,
} from "./agent-runtime-credentials.ts";
import { isSlackAppEnvName } from "./agent-slack-app.ts";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import {
  type PatEnvCopyRoute,
  patEnvCopyBlockers,
} from "./github-pat-env-copy.ts";
import {
  isPlatformOnlySecretName,
  type SecretDelivery,
  type SecretStoreService,
  validateSecretName,
  validateSecretValue,
} from "./secret-store.ts";
import type { TokenCrypto } from "./token-crypto.ts";

export type SecretMoveAction = "move" | "rollback" | "discard";
export type SecretMoveKind = "env" | "route" | "mcpHeader";
export type SecretMoveScope = "agent" | "account";

/**
 * `to_move`: an old copy in use. `moved`: the secret is used, the old copy is
 * kept. `env_copy`: a duplicate of a runtime record entry. `stays`: nothing to
 * move (see `reason`).
 */
export type SecretMoveState = "to_move" | "moved" | "env_copy" | "stays";

/** One place an agent keeps a credential. Names only, never a value. */
export interface SecretMoveItem {
  kind: SecretMoveKind | "runtimeCredential";
  /** The env var, route, MCP server or record entry name. */
  key: string;
  /** MCP servers: the credential (header) name. */
  header?: string;
  /** Routes and MCP servers: where the credential is sent. */
  upstream?: string;
  state: SecretMoveState;
  reason?: string;
  /** The secret now used. */
  secretName?: string;
  /** Env vars: marked secret, or named like a credential. */
  credentialLike?: boolean;
}

export interface SecretMoveInput {
  action: SecretMoveAction;
  kind: SecretMoveKind;
  key: string;
  header?: string;
  /** `move` only; defaults to the agent's own secret. */
  scope?: SecretMoveScope;
  /** `move` of a route or header: the secret to create. */
  secretName?: string;
  /** `move` of a header: an auth scheme to keep out of the secret. */
  scheme?: string;
}

/** What the caller may do. */
export interface SecretMoveCallerScope {
  /** An admin, or the owner of the agent's account. */
  mayUseAccountSecrets: boolean;
}

export interface SecretMoveResult {
  action: SecretMoveAction;
  kind: SecretMoveKind;
  key: string;
  header?: string;
  /** Set by a move into the secret store. */
  secretName?: string;
  scope?: SecretMoveScope;
  /** The secret already held this value. */
  reused?: boolean;
}

export interface SecretMoveRoutes {
  list(agentId: string): Promise<readonly PatEnvCopyRoute[]>;
}

export interface SecretMoveImage {
  accountId: string;
  imageId: string;
}

export interface SecretMoveServiceDeps {
  prisma: PrismaClient;
  crypto: TokenCrypto;
  secrets: Pick<
    SecretStoreService,
    | "matchAccountSecret"
    | "matchEffectiveSecret"
    | "listEffectiveSecrets"
    | "resolveReferencedSecrets"
    | "createAccountSecret"
    | "deleteAccountSecret"
    | "attachAccountSecret"
    | "updateAttachmentDelivery"
    | "setAgentSecret"
    | "deleteAgentSecret"
  >;
  runtimeCredentials: Pick<AgentRuntimeCredentialService, "names" | "set">;
  /** The agent's credential routes, generated ones included. */
  routes: SecretMoveRoutes;
  readImageBaseVersion?: (image: SecretMoveImage) => Promise<string | null>;
}

interface AgentFacts {
  id: string;
  accountId: string;
  selfHosted: boolean;
  imageId: string | null;
}

interface SecretTarget {
  scope: SecretMoveScope;
  name: string;
  value: string;
  delivery: SecretDelivery;
  /**
   * Set for an env var whose caller asked for the agent's own secret: a shared
   * secret of that name with a different value is overridden, not a 409.
   */
  overrideShared?: boolean;
}

/** The secret a move ended on, and how to take back what it created. */
interface EnsuredSecret {
  scope: SecretMoveScope;
  reused: boolean;
  undo: () => Promise<unknown>;
}

const GH_APP_ENV_NAMES: readonly string[] = [
  "GH_APP_PRIVATE_KEY",
  "GH_APP_CLIENT_SECRET",
];
const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;

const noop = async (): Promise<void> => {};

const isBlank = (value: string): boolean => value.trim().length === 0;

const hasHeader = (
  headers: Record<string, McpSecretHeaderRef>,
  name: string,
): boolean =>
  Object.keys(headers).some((h) => h.toLowerCase() === name.toLowerCase());

/**
 * `value` without its auth scheme. 422 unless `scheme` is one word the value
 * starts with: the scheme stays readable, so it must hold no part of the secret.
 */
export function stripAuthScheme(value: string, scheme: string): string {
  if (!AUTH_SCHEME_RE.test(scheme) || !value.startsWith(`${scheme} `)) {
    throw new UnprocessableEntityError(
      "the stored header does not start with that scheme",
    );
  }
  return value.slice(scheme.length + 1);
}

/** Why an env var is not moved into the secret store, or null. */
export function envStaysReason(key: string): string | null {
  if (GH_APP_ENV_NAMES.includes(key)) {
    return "No longer read: delete it.";
  }
  if (key.startsWith("SHIPWRIGHT_")) return "A platform setting.";
  if (isSlackAppEnvName(key)) return "Part of the agent's Slack app details.";
  if (isPlatformOnlySecretName(key)) {
    return "Platform-only: it cannot be exposed to the agent, so it stays a variable.";
  }
  if (!SECRET_NAME_RE.test(key)) {
    return "Secret names are upper-case: this stays a variable.";
  }
  return null;
}

export class SecretMoveService {
  constructor(private readonly deps: SecretMoveServiceDeps) {}

  private async agent(agentId: string): Promise<AgentFacts> {
    const agent = await this.deps.prisma.agent.findUnique({
      where: { id: agentId },
      select: { id: true, accountId: true, selfHosted: true, imageId: true },
    });
    if (!agent) throw new NotFoundError("agent not found");
    return agent;
  }

  /** Where the agent keeps credentials and what can be done with each. */
  async inventory(agentId: string): Promise<SecretMoveItem[]> {
    const agent = await this.agent(agentId);
    const { prisma, runtimeCredentials, secrets } = this.deps;
    const [envRows, routes, servers, record, effective] = await Promise.all([
      prisma.agentEnv.findMany({
        where: { agentId },
        orderBy: { key: "asc" },
      }),
      prisma.agentCredentialRoute.findMany({
        where: { agentId },
        orderBy: { name: "asc" },
      }),
      prisma.agentMcpServer.findMany({
        where: { agentId },
        orderBy: { name: "asc" },
      }),
      runtimeCredentials.names(agentId),
      secrets.listEffectiveSecrets(agentId),
    ]);
    const exposed = new Set(
      effective.filter((s) => s.delivery === "exposed").map((s) => s.name),
    );
    const items: SecretMoveItem[] = [];

    for (const row of envRows) {
      // Not variables: moved into the Slack app details (agent-slack-app.ts).
      if (isSlackAppEnvName(row.key)) continue;
      const base = {
        kind: "env" as const,
        key: row.key,
        credentialLike: row.secret || isCredentialLikeKey(row.key),
      };
      const value = this.tryDecrypt(row.value);
      if (!row.enabled) {
        if (value !== null && !isBlank(value) && exposed.has(row.key)) {
          items.push({ ...base, state: "moved", secretName: row.key });
        }
        continue;
      }
      if (value === null || isBlank(value)) {
        items.push({ ...base, state: "stays", reason: "No value." });
        continue;
      }
      if (isRuntimeCredentialName(row.key)) {
        items.push({
          ...base,
          ...(await this.recordCopyState(agent, row.key, record)),
        });
        continue;
      }
      const reason = envStaysReason(row.key);
      items.push(
        reason
          ? { ...base, state: "stays", reason }
          : { ...base, state: "to_move" },
      );
    }

    for (const route of routes) {
      const base = {
        kind: "route" as const,
        key: route.name,
        upstream: route.upstream,
      };
      if (route.sourceKind === "agent-env") {
        items.push({
          ...base,
          state: "stays",
          reason: `Not served. Move the env var ${route.sourceRef}, then set the route's source to secret:${route.sourceRef}.`,
        });
      } else if (route.literalEncrypted === null) {
      } else if (route.sourceKind === "secret") {
        items.push({
          ...base,
          state: "moved",
          secretName: route.sourceRef ?? "",
        });
      } else if (route.kind === "gh") {
        items.push({
          ...base,
          state: "stays",
          reason: "A gh route's literal is never sent: delete the route.",
        });
      } else {
        items.push({ ...base, state: "to_move" });
      }
    }

    for (const server of servers) {
      if (server.transport === "builtin" || server.authType === "oauth") {
        continue;
      }
      const refs = storedSecretHeaders(server.secretHeaders);
      for (const header of server.credentialKeys) {
        const base = {
          kind: "mcpHeader" as const,
          key: server.name,
          header,
          ...(server.url ? { upstream: server.url } : {}),
        };
        if (server.transport !== "http") {
          items.push({
            ...base,
            state: "stays",
            reason:
              "A stdio server's env cannot reference a secret: it stays write-only on the server.",
          });
        } else if (refs[header]) {
          items.push({
            ...base,
            state: "moved",
            secretName: refs[header].secret,
          });
        } else {
          items.push({ ...base, state: "to_move" });
        }
      }
    }

    for (const name of record) {
      items.push({
        kind: "runtimeCredential",
        key: name,
        state: "stays",
        reason:
          "Write-only runtime credential record: the runtime reads this name from there only.",
      });
    }
    return items;
  }

  /** Moves, restores or discards one old copy. */
  async apply(
    agentId: string,
    input: SecretMoveInput,
    scope: SecretMoveCallerScope,
  ): Promise<SecretMoveResult> {
    if (input.kind !== "env" && !scope.mayUseAccountSecrets) {
      throw new ForbiddenError(
        "only the account owner or an admin can move a credential the agent is not given",
      );
    }
    if (input.scope === "account" && !scope.mayUseAccountSecrets) {
      throw new ForbiddenError(
        "only the account owner or an admin can create or use an account secret",
      );
    }
    if (input.header !== undefined && input.kind !== "mcpHeader") {
      throw new UnprocessableEntityError("header is only for an MCP server");
    }
    if (input.scheme !== undefined && input.kind !== "mcpHeader") {
      throw new UnprocessableEntityError("scheme is only for an MCP header");
    }
    const agent = await this.agent(agentId);
    const done = {
      action: input.action,
      kind: input.kind,
      key: input.key,
      ...(input.header !== undefined ? { header: input.header } : {}),
    };
    switch (input.kind) {
      case "env":
        return { ...done, ...(await this.env(agent, input, scope)) };
      case "route":
        return { ...done, ...(await this.route(agent, input, scope)) };
      default:
        return { ...done, ...(await this.mcpHeader(agent, input, scope)) };
    }
  }

  // ── Env vars ───────────────────────────────────────────────────────────────

  private async env(
    agent: AgentFacts,
    input: SecretMoveInput,
    caller: SecretMoveCallerScope,
  ): Promise<Partial<SecretMoveResult>> {
    const { prisma, crypto } = this.deps;
    const row = await prisma.agentEnv.findUnique({
      where: { agentId_key: { agentId: agent.id, key: input.key } },
    });
    if (!row) throw new NotFoundError("env var not found");
    const value = crypto.decrypt(row.value);
    const update = (data: { value?: string; enabled?: boolean }) =>
      prisma.agentEnv.update({
        where: { id: row.id },
        data: { ...data, source: "custom", updatedAt: new Date() },
      });
    if (isRuntimeCredentialName(input.key)) {
      return this.recordCopy(agent, input, row.enabled, value, () =>
        update({ enabled: false, value: crypto.encrypt("") }),
      );
    }
    const reason = envStaysReason(input.key);
    if (reason) throw new UnprocessableEntityError(reason);
    if (input.secretName !== undefined && input.secretName !== input.key) {
      throw new UnprocessableEntityError(
        "an env var's secret keeps the variable's name",
      );
    }

    if (input.action === "move") {
      if (!row.enabled) throw new ConflictError("already moved");
      const ensured = await this.ensureSecret(
        agent,
        {
          scope: input.scope ?? "agent",
          name: validateSecretName(input.key),
          value,
          delivery: "exposed",
          overrideShared: input.scope === "agent",
        },
        caller,
      );
      await this.orUndo(ensured, () => update({ enabled: false }));
      return {
        secretName: input.key,
        scope: ensured.scope,
        reused: ensured.reused,
      };
    }

    if (row.enabled || isBlank(value)) {
      throw new ConflictError("there is no kept copy of this env var");
    }
    const [secret] = (
      await this.deps.secrets.resolveReferencedSecrets(agent.id, [input.key])
    ).filter((s) => s.delivery === "exposed");
    if (input.action === "rollback") {
      await update({ enabled: true });
    } else {
      if (!secret) {
        throw new ConflictError(
          `secret ${input.key} is not delivered to the agent: the old copy is kept`,
        );
      }
      // The row stays, disabled and empty, so a template does not re-add it.
      await update({ value: crypto.encrypt("") });
    }
    return { secretName: input.key };
  }

  private async recordCopyState(
    agent: AgentFacts,
    key: string,
    record: readonly string[],
  ): Promise<Pick<SecretMoveItem, "state" | "reason">> {
    const held = record.includes(key);
    if (!held && PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES.includes(key)) {
      return { state: "stays", reason: "Minted by the platform." };
    }
    if (!held) {
      return {
        state: "to_move",
        reason: "Ignored by the runtime: move it into the runtime record.",
      };
    }
    const blockers = await this.patBlockers(agent, key);
    return blockers.length > 0
      ? {
          state: "stays",
          reason: `This agent still needs the env copy (${blockers.join(", ")}).`,
        }
      : { state: "env_copy" };
  }

  private async patBlockers(agent: AgentFacts, key: string): Promise<string[]> {
    if (key !== "GH_TOKEN") return [];
    const { imageId, accountId } = agent;
    return patEnvCopyBlockers({
      selfHosted: agent.selfHosted,
      imageId,
      platformBaseVersion:
        imageId && this.deps.readImageBaseVersion
          ? await this.deps.readImageBaseVersion({ accountId, imageId })
          : null,
      routes: await this.deps.routes.list(agent.id),
    });
  }

  /** An env var under a runtime record name. The record is never deleted. */
  private async recordCopy(
    agent: AgentFacts,
    input: SecretMoveInput,
    enabled: boolean,
    value: string,
    drop: () => Promise<unknown>,
  ): Promise<Partial<SecretMoveResult>> {
    if (input.action === "rollback") {
      throw new UnprocessableEntityError(
        "the runtime does not read this env var: there is nothing to roll back",
      );
    }
    if (!enabled) throw new ConflictError("there is no env copy of this name");
    const record = await this.deps.runtimeCredentials.names(agent.id);
    const held = record.includes(input.key);
    if (input.action === "move") {
      if (held) {
        throw new ConflictError(
          "the runtime record already holds this name: discard the env copy",
        );
      }
      if (PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES.includes(input.key)) {
        throw new UnprocessableEntityError("minted by the platform");
      }
      await this.deps.runtimeCredentials.set(agent.id, { [input.key]: value });
      if ((await this.patBlockers(agent, input.key)).length === 0) await drop();
      return {};
    }
    if (!held) {
      throw new ConflictError(
        "the runtime record does not hold this name: move it first",
      );
    }
    const blockers = await this.patBlockers(agent, input.key);
    if (blockers.length > 0) {
      throw new ConflictError(
        `this agent still needs the env copy (${blockers.join(", ")})`,
      );
    }
    await drop();
    return {};
  }

  // ── Route literals ─────────────────────────────────────────────────────────

  private async route(
    agent: AgentFacts,
    input: SecretMoveInput,
    caller: SecretMoveCallerScope,
  ): Promise<Partial<SecretMoveResult>> {
    const { prisma, crypto } = this.deps;
    const row = await prisma.agentCredentialRoute.findFirst({
      where: { agentId: agent.id, name: input.key },
    });
    if (!row) throw new NotFoundError("credential route not found");
    const update = (data: {
      sourceKind?: string;
      sourceRef?: string | null;
      secretApproval?: string | null;
      literalEncrypted?: null;
    }) =>
      prisma.agentCredentialRoute.update({
        where: { id: row.id },
        data: { ...data, source: "custom", updatedAt: new Date() },
      });

    if (input.action === "move") {
      if (
        row.sourceKind !== "literal" ||
        row.literalEncrypted === null ||
        row.kind === "gh"
      ) {
        throw new ConflictError("this route has no literal to move");
      }
      const name = validateSecretName(input.secretName);
      const ensured = await this.ensureSecret(
        agent,
        {
          scope: input.scope ?? "agent",
          name,
          value: crypto.decrypt(row.literalEncrypted),
          delivery: "broker",
        },
        caller,
      );
      await this.orUndo(ensured, () =>
        update({
          sourceKind: "secret",
          sourceRef: name,
          secretApproval: routeSecretFingerprint(agent.accountId, {
            kind: row.kind,
            upstream: row.upstream,
            policy: row.policy as unknown as CredentialRoutePolicy,
            secretName: name,
            scopes: row.scopes,
          }),
        }),
      );
      return { secretName: name, scope: ensured.scope, reused: ensured.reused };
    }

    if (row.sourceKind !== "secret" || row.literalEncrypted === null) {
      throw new ConflictError("this route has no kept literal");
    }
    const secretName = row.sourceRef ?? "";
    if (input.action === "rollback") {
      await update({
        sourceKind: "literal",
        sourceRef: null,
        secretApproval: null,
      });
    } else {
      await this.assertDeliverable(
        agent.id,
        secretName,
        row.secretApproval ===
          routeSecretFingerprint(agent.accountId, {
            kind: row.kind,
            upstream: row.upstream,
            policy: row.policy as unknown as CredentialRoutePolicy,
            secretName,
            scopes: row.scopes,
          }),
      );
      await update({ literalEncrypted: null });
    }
    return { secretName };
  }

  // ── MCP server headers ─────────────────────────────────────────────────────

  private async mcpHeader(
    agent: AgentFacts,
    input: SecretMoveInput,
    caller: SecretMoveCallerScope,
  ): Promise<Partial<SecretMoveResult>> {
    const { prisma, crypto } = this.deps;
    const header = input.header;
    if (!header) throw new UnprocessableEntityError("header is required");
    const row = await prisma.agentMcpServer.findFirst({
      where: { agentId: agent.id, name: input.key },
    });
    if (!row) throw new NotFoundError("MCP server not found");
    if (row.transport !== "http" || row.authType === "oauth") {
      throw new UnprocessableEntityError(
        "only the headers of an http server without OAuth can use a secret",
      );
    }
    if (!row.credentialsEncrypted || !row.credentialKeys.includes(header)) {
      throw new ConflictError(`the server stores no ${header} credential`);
    }
    const credentials = JSON.parse(
      crypto.decrypt(row.credentialsEncrypted),
    ) as Record<string, string>;
    const refs = storedSecretHeaders(row.secretHeaders);
    const fingerprint = (secretHeaders: Record<string, McpSecretHeaderRef>) =>
      mcpSecretFingerprint(agent.accountId, { ...row, secretHeaders });
    const approved = row.secretApproval === fingerprint(refs);
    const update = (data: {
      secretHeaders?: Record<string, McpSecretHeaderRef>;
      secretApproval?: string | null;
      credentialsEncrypted?: string | null;
      credentialKeys?: string[];
    }) => {
      const { secretHeaders, ...rest } = data;
      return prisma.agentMcpServer.update({
        where: { id: row.id },
        data: {
          ...rest,
          ...(secretHeaders
            ? {
                secretHeaders:
                  Object.keys(secretHeaders).length > 0
                    ? ({
                        ...secretHeaders,
                      } as unknown as Prisma.InputJsonObject)
                    : Prisma.DbNull,
              }
            : {}),
          source: "custom",
          updatedAt: new Date(),
        },
      });
    };

    if (input.action === "move") {
      if (hasHeader(refs, header)) throw new ConflictError("already moved");
      // Saving an approval covers every reference, so none may be unapproved.
      // What one resolves to now does not matter: an own or missing secret can
      // be replaced by a shared one later, which would then be sent.
      if (!approved && Object.keys(refs).length > 0) {
        const names = [...new Set(Object.values(refs).map((r) => r.secret))];
        throw new ConflictError(
          `the server's use of ${names.join(", ")} is not approved: the account owner or an admin must save the server's secret headers again, or remove them, first`,
        );
      }
      const name = validateSecretName(input.secretName);
      let value = credentials[header] ?? "";
      if (input.scheme !== undefined) {
        value = stripAuthScheme(value, input.scheme);
      }
      // Every read of the row validates the references: refuse here, before
      // anything is created, what a read would refuse.
      const next = storedSecretHeaders({
        ...refs,
        [header]: {
          secret: name,
          ...(input.scheme !== undefined ? { scheme: input.scheme } : {}),
        },
      });
      const ensured = await this.ensureSecret(
        agent,
        {
          scope: input.scope ?? "agent",
          name,
          value,
          delivery: "broker",
        },
        caller,
      );
      await this.orUndo(ensured, () =>
        update({ secretHeaders: next, secretApproval: fingerprint(next) }),
      );
      return { secretName: name, scope: ensured.scope, reused: ensured.reused };
    }

    const ref = refs[header];
    if (!ref) throw new ConflictError("this header has not been moved");
    if (input.action === "rollback") {
      const { [header]: _removed, ...rest } = refs;
      await update({
        secretHeaders: rest,
        secretApproval:
          approved && Object.keys(rest).length > 0 ? fingerprint(rest) : null,
      });
    } else {
      await this.assertDeliverable(agent.id, ref.secret, approved);
      const { [header]: _old, ...rest } = credentials;
      const keys = Object.keys(rest);
      await update({
        credentialsEncrypted:
          keys.length > 0 ? crypto.encrypt(JSON.stringify(rest)) : null,
        credentialKeys: keys,
      });
    }
    return { secretName: ref.secret };
  }

  // ── Secrets ────────────────────────────────────────────────────────────────

  /** 409 unless a route or header referencing `name` would be sent its value. */
  private async assertDeliverable(
    agentId: string,
    name: string,
    approved: boolean,
  ): Promise<void> {
    const [secret] = await this.deps.secrets.resolveReferencedSecrets(agentId, [
      name,
    ]);
    if (!secret || (secret.source !== "agent" && !approved)) {
      throw new ConflictError(
        `secret ${name} is not delivered to the agent: the old copy is kept`,
      );
    }
  }

  /**
   * 409 when a route, an MCP header or the model sign-in of the agent uses the
   * shared secret `name`: an own secret of that name would be sent there
   * instead, and needs no approval.
   */
  private async assertNotReferenced(
    agentId: string,
    name: string,
  ): Promise<void> {
    const { prisma } = this.deps;
    const [route, servers, signIn] = await Promise.all([
      prisma.agentCredentialRoute.findFirst({
        where: { agentId, sourceKind: "secret", sourceRef: name },
        select: { name: true },
      }),
      prisma.agentMcpServer.findMany({
        where: { agentId },
        select: { name: true, secretHeaders: true },
      }),
      prisma.agent.findFirst({
        where: { id: agentId, modelSignInSecret: name },
        select: { id: true },
      }),
    ]);
    const server = servers.find((s) =>
      Object.values(storedSecretHeaders(s.secretHeaders)).some(
        (ref) => ref.secret === name,
      ),
    );
    const user = route
      ? `credential route ${route.name}`
      : server
        ? `MCP server ${server.name}`
        : signIn && "the model sign-in";
    if (user) {
      throw new ConflictError(
        `${user} uses the shared secret ${name}, which an own secret would replace: point it at another secret first`,
      );
    }
  }

  private async orUndo(
    ensured: EnsuredSecret,
    write: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await write();
    } catch (err) {
      await ensured.undo();
      throw err;
    }
  }

  /**
   * Makes the agent receive `value` as the secret `name`, without ever
   * changing a stored value: an identical secret is reused, a different one is
   * a 409, unless the target overrides a shared one with the agent's own. Only
   * admins and owners learn whether an account secret matches.
   */
  private async ensureSecret(
    agent: AgentFacts,
    target: SecretTarget,
    caller: SecretMoveCallerScope,
  ): Promise<EnsuredSecret> {
    const { secrets } = this.deps;
    const { name, value, delivery } = target;
    validateSecretValue(value);
    const current = await secrets.matchEffectiveSecret(agent.id, name, value);
    const different = () =>
      new ConflictError(
        delivery === "exposed"
          ? `secret ${name} already holds a different value: resolve which value is right first, or, for a shared secret, move with scope agent to keep this agent's own value`
          : `secret ${name} already holds a different value: use another name, or resolve which value is right first`,
      );
    const needsExposing =
      current !== null &&
      delivery === "exposed" &&
      current.secret.delivery !== "exposed";

    if (current?.secret.source === "agent") {
      if (target.scope === "account") {
        throw new ConflictError(
          `the agent's own secret ${name} would override the account secret: delete it first`,
        );
      }
      if (!current.same) throw different();
      if (needsExposing) {
        await secrets.setAgentSecret(agent.id, name, { delivery });
      }
      return { scope: "agent", reused: true, undo: noop };
    }

    if (current && !caller.mayUseAccountSecrets) {
      throw new ConflictError(
        `a shared secret ${name} already reaches this agent: the account owner or an admin must move this value`,
      );
    }

    const overrides =
      current !== null && !current.same && target.overrideShared === true;
    if (overrides) await this.assertNotReferenced(agent.id, name);

    if ((!current || overrides) && target.scope === "agent") {
      await secrets.setAgentSecret(agent.id, name, { value, delivery });
      return {
        scope: "agent",
        reused: false,
        undo: () => secrets.deleteAgentSecret(agent.id, name),
      };
    }

    const account = current
      ? { secretId: current.secret.secretId as string, same: current.same }
      : await secrets.matchAccountSecret(agent.accountId, name, value);
    if (account && !account.same) throw different();
    const secretId =
      account?.secretId ??
      (await secrets.createAccountSecret(agent.accountId, { name, value })).id;
    const undo: EnsuredSecret["undo"] = account
      ? noop
      : () =>
          secrets.deleteAccountSecret(agent.accountId, secretId, {
            confirm: true,
          });
    if (current && needsExposing && current.secret.via === "agent") {
      await secrets.updateAttachmentDelivery(
        agent.accountId,
        secretId,
        current.secret.attachmentId as string,
        delivery,
      );
    } else if (!current || needsExposing) {
      try {
        await secrets.attachAccountSecret(agent.accountId, secretId, {
          agentId: agent.id,
          delivery,
        });
      } catch (err) {
        await undo();
        throw err;
      }
    }
    return { scope: "account", reused: account !== null, undo };
  }

  private tryDecrypt(stored: string): string | null {
    try {
      return this.deps.crypto.decrypt(stored);
    } catch {
      return null;
    }
  }
}
