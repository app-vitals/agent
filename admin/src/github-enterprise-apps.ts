/**
 * admin/src/github-enterprise-apps.ts
 * GitHubEnterpriseAppService — storage for the two optional admin-level GitHub
 * Apps ('installer' and 'lookup'), exactly one row per (accountId, role).
 * There is no deployment-wide pair and no fallback (account-consistency-6.3):
 * an account with no App of its own has none and configures its own. Every
 * method still takes an optional accountId; without one, reads find nothing
 * and save() is refused (422). No rows means the feature is off.
 *
 * The private key is encrypted on write (AES-256-GCM via TokenCrypto) and is
 * never returned by any read path: reads return metadata plus a `keySet` flag.
 * Only getPrivateKey() decrypts, for server-side use by the app-token minter.
 *
 * Deliberate differences from AgentEnvService:
 *  - save() refuses when no encryption key is configured (no plain-text fallback);
 *  - decrypt is strict (failure throws; ciphertext is never passed on as a PEM);
 *  - separate table, so the key can never reach the agent config bundle;
 *  - no key rotation.
 * Errors never include the PEM.
 */

import type { PrismaClient } from "../prisma/client/client.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { requireSettingAccount } from "./account-scoped-settings.ts";
import { ApiError, UnprocessableEntityError } from "./errors.ts";
import type { TokenCrypto } from "./token-crypto.ts";

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const GITHUB_ENTERPRISE_APP_ROLES = ["installer", "lookup"] as const;
export type GitHubEnterpriseAppRole =
  (typeof GITHUB_ENTERPRISE_APP_ROLES)[number];

export interface GitHubEnterpriseAppMetadata {
  /** The owning account (always set; the type stays optional for consumers). */
  accountId?: string | null;
  role: string;
  appId: string;
  slug: string;
  enterpriseSlug: string | null;
  /** True when an encrypted private key is stored. The key itself is never returned. */
  keySet: boolean;
  lastValidationStatus: string | null;
  lastValidatedAt: Date | null;
  lastValidationError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SaveGitHubEnterpriseAppInput {
  /** The owning account. Required: omitted/null is refused (422). */
  accountId?: string | null;
  role: GitHubEnterpriseAppRole;
  appId: string;
  slug: string;
  /** installer only */
  enterpriseSlug?: string | null;
  /** PEM; encrypted before it is stored. */
  privateKey: string;
}

interface GitHubEnterpriseAppRow {
  accountId?: string | null;
  role: string;
  appId: string;
  slug: string;
  enterpriseSlug: string | null;
  privateKeyEncrypted: string;
  lastValidationStatus: string | null;
  lastValidatedAt: Date | null;
  lastValidationError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class PrivateKeyEncryptionUnavailableError extends UnprocessableEntityError {
  constructor() {
    super(
      "SHIPWRIGHT_ENCRYPTION_KEY is not configured; refusing to store a GitHub App private key unencrypted. Set it to a 64-character hex string (openssl rand -hex 32) and retry.",
    );
    this.name = "PrivateKeyEncryptionUnavailableError";
  }
}

export class PrivateKeyDecryptError extends ApiError {
  constructor(role: string) {
    super(
      500,
      `failed to decrypt the stored private key for GitHub Enterprise App '${role}': the value is corrupt or SHIPWRIGHT_ENCRYPTION_KEY changed; re-save the key`,
    );
    this.name = "PrivateKeyDecryptError";
  }
}

/** Serializer: metadata plus a keySet flag. Never includes key material. */
export function toGitHubEnterpriseAppMetadata(
  row: GitHubEnterpriseAppRow,
): GitHubEnterpriseAppMetadata {
  return {
    accountId: row.accountId ?? null,
    role: row.role,
    appId: row.appId,
    slug: row.slug,
    enterpriseSlug: row.enterpriseSlug,
    keySet: row.privateKeyEncrypted.length > 0,
    lastValidationStatus: row.lastValidationStatus,
    lastValidatedAt: row.lastValidatedAt,
    lastValidationError: row.lastValidationError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function assertRole(role: string): asserts role is GitHubEnterpriseAppRole {
  if (!(GITHUB_ENTERPRISE_APP_ROLES as readonly string[]).includes(role)) {
    throw new UnprocessableEntityError(
      `role must be one of: ${GITHUB_ENTERPRISE_APP_ROLES.join(", ")}`,
    );
  }
}

export class GitHubEnterpriseAppService {
  constructor(
    private prisma: PrismaClient,
    /** Strict crypto (see makeStrictTokenCrypto); null when no encryption key is configured. */
    private crypto: TokenCrypto | null,
    private clock: Clock = SystemClock(),
  ) {}

  /** The account's own row for `role`: no fallback, nothing without an account. */
  private async findExact(
    role: GitHubEnterpriseAppRole,
    accountId: string | null | undefined,
  ) {
    if (!accountId) return null;
    return this.prisma.gitHubEnterpriseApp.findFirst({
      where: { role, accountId },
    });
  }

  /** Create or replace the app for a (accountId, role). Resets validation state. */
  async save(
    input: SaveGitHubEnterpriseAppInput,
  ): Promise<GitHubEnterpriseAppMetadata> {
    assertRole(input.role);
    const accountId = requireSettingAccount(input.accountId, "A GitHub App");
    if (!this.crypto) throw new PrivateKeyEncryptionUnavailableError();
    if (!input.privateKey) {
      throw new UnprocessableEntityError("privateKey is required");
    }
    const data = {
      appId: input.appId,
      slug: input.slug,
      enterpriseSlug:
        input.role === "installer" ? (input.enterpriseSlug ?? null) : null,
      privateKeyEncrypted: this.crypto.encrypt(input.privateKey),
      lastValidationStatus: null,
      lastValidatedAt: null,
      lastValidationError: null,
      updatedAt: this.clock.now(),
    };
    // The (accountId, role) unique index rejects a racing duplicate insert.
    const existing = await this.findExact(input.role, accountId);
    const row = existing
      ? await this.prisma.gitHubEnterpriseApp.update({
          where: { id: existing.id },
          data,
        })
      : await this.prisma.gitHubEnterpriseApp.create({
          data: { role: input.role, accountId, ...data },
        });
    return toGitHubEnterpriseAppMetadata(row);
  }

  /** The account's own App for `role`, or null (no fallback; null without an account). */
  async get(
    role: GitHubEnterpriseAppRole,
    accountId?: string | null,
  ): Promise<GitHubEnterpriseAppMetadata | null> {
    assertRole(role);
    const row = await this.findExact(role, accountId);
    return row ? toGitHubEnterpriseAppMetadata(row) : null;
  }

  /** The account's own Apps (empty without an account). */
  async list(
    accountId?: string | null,
  ): Promise<GitHubEnterpriseAppMetadata[]> {
    if (!accountId) return [];
    const rows = await this.prisma.gitHubEnterpriseApp.findMany({
      where: { accountId },
      orderBy: { role: "asc" },
    });
    return rows.map(toGitHubEnterpriseAppMetadata);
  }

  /** Ids of the accounts with at least one App (no key material). */
  async listAccountIds(): Promise<string[]> {
    const rows = await this.prisma.gitHubEnterpriseApp.findMany({
      select: { accountId: true },
      distinct: ["accountId"],
    });
    return rows.map((r) => r.accountId);
  }

  /** Delete the account's App for `role`. No-ops if absent or without an account. */
  async delete(
    role: GitHubEnterpriseAppRole,
    accountId?: string | null,
  ): Promise<void> {
    assertRole(role);
    if (!accountId) return;
    await this.prisma.gitHubEnterpriseApp.deleteMany({
      where: { role, accountId },
    });
  }

  /**
   * Server-side only: decrypt the stored PEM of the account's own App for
   * `role`. Strict — any failure throws PrivateKeyDecryptError (never includes
   * the PEM or ciphertext). Returns null when the account has no such App, or
   * without an account.
   */
  async getPrivateKey(
    role: GitHubEnterpriseAppRole,
    accountId?: string | null,
  ): Promise<string | null> {
    assertRole(role);
    if (!this.crypto) throw new PrivateKeyEncryptionUnavailableError();
    const row = await this.findExact(role, accountId);
    if (!row) return null;
    try {
      return this.crypto.decrypt(row.privateKeyEncrypted);
    } catch {
      throw new PrivateKeyDecryptError(role);
    }
  }

  /** Record the outcome of a validation attempt on exactly this (accountId, role). The error text must not contain key material. */
  async recordValidation(
    role: GitHubEnterpriseAppRole,
    result: { status: string; error?: string | null },
    accountId?: string | null,
  ): Promise<void> {
    assertRole(role);
    if (!accountId) return;
    await this.prisma.gitHubEnterpriseApp.updateMany({
      where: { role, accountId },
      data: {
        lastValidationStatus: result.status,
        lastValidatedAt: this.clock.now(),
        lastValidationError: result.error ?? null,
        updatedAt: this.clock.now(),
      },
    });
  }
}
