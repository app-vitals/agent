/**
 * admin/src/agent-runtime-credentials.ts
 * AgentRuntimeCredentialService — per-agent secrets that only the agent's
 * runtime reads (the Slack bot and app tokens, the Groq and ElevenLabs API keys,
 * the task-store admin token, the tools token, the GitHub PAT).
 *
 * One row per (agent, name). Values are encrypted with the same TokenCrypto
 * (AES-256-GCM via SHIPWRIGHT_ENCRYPTION_KEY) as AgentEnvService. The record is
 * write-only for operators: list() and names() return names and timestamps,
 * never a value; only resolve() decrypts, for the runtime-only resolved
 * endpoint (and admin-side senders that already held the env value). A name
 * must be on RUNTIME_CREDENTIAL_NAMES. Values never appear in an error message
 * or log line.
 *
 * The record is the only source for these names
 * (RECORD_ONLY_CREDENTIAL_NAMES): the runtime and admin ignore a bundle value
 * under them (runtime/runtime-credentials.ts). Connecting a GitHub PAT stores
 * it here (github-provisioning-service.ts).
 */

import { withoutRecordOnlyCredentials } from "@app-vitals/agent-lib/credential-source";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentSlackAppService } from "./agent-slack-app.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { ApiError, UnprocessableEntityError } from "./errors.ts";
import {
  failSecretRead,
  SecretDecryptError,
  type TokenCrypto,
} from "./token-crypto.ts";

/** The Slack tokens the runtime reads from the record. */
export const SLACK_RUNTIME_CREDENTIAL_NAMES: readonly string[] = [
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
];

/**
 * Whether the names include every Slack token. The runtime skips Slack unless
 * it has both (hasSlackCredentials in runtime/slack.ts), so one alone is not
 * connected.
 */
export function hasSlackTokens(names: readonly string[]): boolean {
  return SLACK_RUNTIME_CREDENTIAL_NAMES.every((name) => names.includes(name));
}

/**
 * The voice API keys the runtime reads from the record. ELEVENLABS_VOICE_ID is
 * a voice choice, not a secret, and stays in the env bundle.
 */
export const VOICE_RUNTIME_CREDENTIAL_NAMES: readonly string[] = [
  "GROQ_API_KEY",
  "ELEVENLABS_API_KEY",
];

/**
 * The task-store admin token. Only the runtime reads it, so it lives in the
 * record; a leftover env bundle copy is ignored.
 */
export const TASK_STORE_ADMIN_TOKEN_CREDENTIAL_NAMES: readonly string[] = [
  "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
];

/**
 * The agent's tools-kind token (SHIPWRIGHT_AGENT_TOOLS_API_KEY). Admin mints
 * and rotates it into the record (agent-tools-token.ts); the runtime hands it
 * to the model's process as SHIPWRIGHT_AGENT_API_KEY (lib/child-env.ts). A
 * leftover env bundle copy is ignored.
 */
export const TOOLS_TOKEN_CREDENTIAL_NAMES: readonly string[] = [
  "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
];

/**
 * The agent's GitHub PAT. The runtime reads it from the record only (an env
 * bundle copy is ignored) and hands it to the credential broker without placing
 * it in its process env.
 */
export const GITHUB_PAT_RUNTIME_CREDENTIAL_NAMES: readonly string[] = [
  "GH_TOKEN",
];

/**
 * Names the platform mints itself. An env bundle write never mirrors into the
 * record for these (a bulk env replace that omits one must not delete the
 * minted value); only the minting service writes them.
 */
export const PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES: readonly string[] = [
  ...TOOLS_TOKEN_CREDENTIAL_NAMES,
];

/** Every name the record accepts. */
export const RUNTIME_CREDENTIAL_NAMES: readonly string[] = [
  ...SLACK_RUNTIME_CREDENTIAL_NAMES,
  ...VOICE_RUNTIME_CREDENTIAL_NAMES,
  ...TASK_STORE_ADMIN_TOKEN_CREDENTIAL_NAMES,
  ...TOOLS_TOKEN_CREDENTIAL_NAMES,
  ...GITHUB_PAT_RUNTIME_CREDENTIAL_NAMES,
];

/** A stored runtime credential as operators see it: no value. */
export interface AgentRuntimeCredentialView {
  name: string;
  updatedAt: string;
}

/** Whether `name` may be stored in the record. */
export function isRuntimeCredentialName(name: string): boolean {
  return RUNTIME_CREDENTIAL_NAMES.includes(name);
}

/**
 * Validates a write. Names must be allowlisted and values non-empty strings.
 * Messages name fields, never values.
 */
export function validateRuntimeCredentialValues(
  values: Record<string, unknown>,
): Record<string, string> {
  const entries = Object.entries(values);
  if (entries.length === 0) {
    throw new UnprocessableEntityError(
      "values must name at least one credential",
    );
  }
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!isRuntimeCredentialName(name)) {
      throw new UnprocessableEntityError(
        `${name} is not a runtime credential; allowed: ${RUNTIME_CREDENTIAL_NAMES.join(", ")}`,
      );
    }
    if (typeof value !== "string" || value.trim() === "") {
      throw new UnprocessableEntityError(`${name} must be a non-empty string`);
    }
    out[name] = value;
  }
  return out;
}

/**
 * The env a reader should use: the bundle env minus the record-only names,
 * with every non-empty record value laid over it. A bundle value under a
 * record name is ignored. Pure.
 */
export function withRuntimeCredentials(
  bundleEnv: Readonly<Record<string, string>> | undefined,
  record: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out = withoutRecordOnlyCredentials(bundleEnv ?? {});
  for (const [name, value] of Object.entries(record ?? {})) {
    if (value) out[name] = value;
  }
  return out;
}

/**
 * The record's decrypted values for an admin-side reader, or `{}` when no
 * record is configured or it cannot be read.
 */
export async function resolveRuntimeCredentialsOrEmpty(
  service: Pick<AgentRuntimeCredentialService, "resolve"> | undefined,
  agentId: string,
): Promise<Record<string, string>> {
  if (!service) return {};
  try {
    return await service.resolve(agentId);
  } catch {
    return {};
  }
}

/** An env bundle write to mirror into the runtime credential record. */
export interface RuntimeCredentialEnvWrite {
  /** Keys written to the bundle, with their new values. */
  set?: Readonly<Record<string, string>>;
  /** Keys removed from the bundle. */
  removed?: readonly string[];
}

/** Whether an env bundle write of `name` is mirrored into the record. */
function isMirroredName(name: string): boolean {
  return (
    isRuntimeCredentialName(name) &&
    !PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES.includes(name)
  );
}

/**
 * Mirrors an env bundle write of a record name (the Slack tokens, the GitHub
 * PAT) into the record, so a rotate or disconnect through the env routes reaches
 * the record, the only copy the runtime reads. PAT connect writes
 * both stores itself and does not use this. A set with a
 * non-empty value upserts the row; a removal or an empty value deletes it.
 * Other keys, and the names the platform mints (the tools token), are
 * ignored. No-op without a service.
 */
export async function mirrorEnvWriteToRuntimeCredentials(
  service: Pick<AgentRuntimeCredentialService, "set" | "delete"> | undefined,
  agentId: string,
  write: RuntimeCredentialEnvWrite,
): Promise<void> {
  if (!service) return;
  const toSet: Record<string, string> = {};
  const toDelete = new Set<string>();
  for (const [name, value] of Object.entries(write.set ?? {})) {
    if (!isMirroredName(name)) continue;
    if (value.trim() === "") toDelete.add(name);
    else toSet[name] = value;
  }
  for (const name of write.removed ?? []) {
    if (isMirroredName(name) && !(name in toSet)) toDelete.add(name);
  }
  if (Object.keys(toSet).length > 0) await service.set(agentId, toSet);
  if (toDelete.size > 0) await service.delete(agentId, [...toDelete]);
}

/**
 * The record names a bulk env replace removes: every record name the new env
 * omits, except the GitHub PAT, which is removed only when the env held it. A
 * PAT held only in the record is not part of the env the caller replaces.
 */
export function runtimeCredentialsRemovedByReplace(
  nextEnv: Readonly<Record<string, string>>,
  heldEnvKeys: readonly string[],
): string[] {
  return RUNTIME_CREDENTIAL_NAMES.filter(
    (name) =>
      !(name in nextEnv) &&
      (!GITHUB_PAT_RUNTIME_CREDENTIAL_NAMES.includes(name) ||
        heldEnvKeys.includes(name)),
  );
}

export class AgentRuntimeCredentialService {
  constructor(
    private prisma: PrismaClient,
    private crypto: TokenCrypto,
    private clock: Clock = SystemClock(),
  ) {}

  /** The agent's stored credentials by name. Names and timestamps only. */
  async list(agentId: string): Promise<AgentRuntimeCredentialView[]> {
    const rows = await this.prisma.agentRuntimeCredential.findMany({
      where: { agentId },
      select: { name: true, updatedAt: true },
      orderBy: { name: "asc" },
    });
    return rows.map((r) => ({
      name: r.name,
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  /** The names stored for the agent. */
  async names(agentId: string): Promise<string[]> {
    return (await this.list(agentId)).map((r) => r.name);
  }

  /**
   * Upserts the given names (other stored names are unchanged). 422 for an
   * unknown agent, an unknown name or an empty value.
   */
  async set(
    agentId: string,
    values: Record<string, string>,
  ): Promise<AgentRuntimeCredentialView[]> {
    const valid = validateRuntimeCredentialValues(values);
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { id: true },
    });
    if (!agent) throw new UnprocessableEntityError("agent not found");
    const now = this.clock.now();
    await this.prisma.$transaction(
      Object.entries(valid).map(([name, value]) => {
        const valueEncrypted = this.crypto.encrypt(value);
        return this.prisma.agentRuntimeCredential.upsert({
          where: { agentId_name: { agentId, name } },
          create: { agentId, name, valueEncrypted, updatedAt: now },
          update: { valueEncrypted, updatedAt: now },
        });
      }),
    );
    return this.list(agentId);
  }

  /** Deletes the given names. Returns how many rows were removed. */
  async delete(agentId: string, names: readonly string[]): Promise<number> {
    const result = await this.prisma.agentRuntimeCredential.deleteMany({
      where: { agentId, name: { in: [...names] } },
    });
    return result.count;
  }

  /**
   * The decrypted values by name, for the runtime-only resolved endpoint,
   * plus the Slack signing secret from the agent's Slack app details (the
   * runtime reads it as SLACK_SIGNING_SECRET; it is not a record name, so it
   * is not listed or writable here).
   * Throws a generic 500 (no ciphertext, no values) when a row cannot be
   * decrypted.
   */
  async resolve(agentId: string): Promise<Record<string, string>> {
    const rows = await this.prisma.agentRuntimeCredential.findMany({
      where: { agentId },
      select: { name: true, valueEncrypted: true },
      orderBy: { name: "asc" },
    });
    const out: Record<string, string> = {};
    try {
      for (const row of rows) {
        out[row.name] = this.crypto.decrypt(row.valueEncrypted);
      }
    } catch (err) {
      if (err instanceof SecretDecryptError) {
        failSecretRead(
          err,
          "AgentRuntimeCredential",
          agentId,
          "failed to decrypt runtime credentials",
        );
      }
      throw new ApiError(500, "failed to decrypt runtime credentials");
    }
    const signingSecret = await this.slackSigningSecret(agentId);
    if (signingSecret) out.SLACK_SIGNING_SECRET = signingSecret;
    return out;
  }

  /** Socket Mode works without it, so a failure never fails the other values. */
  private async slackSigningSecret(agentId: string): Promise<string | null> {
    try {
      return await new AgentSlackAppService(
        this.prisma,
        this.crypto,
        this.clock,
      ).signingSecret(agentId);
    } catch {
      console.error(
        `[shipwright admin] could not read the Slack signing secret of agent ${agentId}`,
      );
      return null;
    }
  }
}
