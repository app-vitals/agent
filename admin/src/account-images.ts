/**
 * admin/src/account-images.ts
 * Account registries and images (AENV-1.1): service layer scoped by accountId.
 *
 * A registry carries a read-only pull credential, encrypted with TokenCrypto
 * (AES-256-GCM, SHIPWRIGHT_ENCRYPTION_KEY) before it is stored. No read method
 * returns it: the read view has only a `hasCredential` flag. Wire this with
 * makeStrictTokenCrypto() so a missing key refuses to store plain text.
 *
 * Deleting a registry that has images, or an image assigned to an agent, is
 * refused with a ConflictError.
 */

import type { PrismaClient } from "../prisma/client/client.ts";
import { ConflictError, NotFoundError } from "./errors.ts";
import type { TokenCrypto } from "./token-crypto.ts";

// ─── Scan status and scanner ──────────────────────────────────────────────────

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const SCAN_STATUSES = [
  "not_scanned",
  "scanning",
  "clean",
  "findings",
  "failed",
] as const;
export type ScanStatus = (typeof SCAN_STATUSES)[number];

export interface ImageScanTarget {
  registryHost: string;
  repository: string;
  /** Resolved digest when known; scanners should prefer it over the tag. */
  digest: string | null;
  tag: string;
}

export interface ImageScanResult {
  status: ScanStatus;
  /** Free-form summary (counts, report link); never a credential. */
  summary?: string;
}

/** A vulnerability scanner for images. No implementation exists yet. */
export interface ScannerInterface {
  scan(target: ImageScanTarget): Promise<ImageScanResult>;
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CreateRegistryInput {
  name: string;
  host: string;
  repositoryPrefix?: string | null;
  /** Write-only read-only pull credential; encrypted before it is stored. */
  credential?: string | null;
}

/** Read shape. Has no credential field, only a presence flag. */
export interface AccountRegistryView {
  id: string;
  accountId: string;
  name: string;
  host: string;
  repositoryPrefix: string | null;
  hasCredential: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateImageInput {
  registryId: string;
  repository: string;
  /** The tag as entered. */
  tag: string;
  /** The digest the tag resolved to, when resolved. */
  digest?: string | null;
  resolvedAt?: Date | null;
  platformBaseVersion?: string | null;
}

export interface ImageResolutionInput {
  digest: string;
  resolvedAt: Date;
  /** Omitted keeps the stored value; null clears it. */
  platformBaseVersion?: string | null;
}

export interface AccountImageView {
  id: string;
  accountId: string;
  registryId: string;
  repository: string;
  tag: string;
  digest: string | null;
  resolvedAt: Date | null;
  scanStatus: string;
  platformBaseVersion: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// Explicit select. The ciphertext is read only to derive hasCredential and is
// never copied into the view.
const REGISTRY_SELECT = {
  id: true,
  accountId: true,
  name: true,
  host: true,
  repositoryPrefix: true,
  createdAt: true,
  updatedAt: true,
  credentialEncrypted: true,
} as const;

interface RegistryRow {
  id: string;
  accountId: string;
  name: string;
  host: string;
  repositoryPrefix: string | null;
  credentialEncrypted: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function toRegistryView(r: RegistryRow): AccountRegistryView {
  return {
    id: r.id,
    accountId: r.accountId,
    name: r.name,
    host: r.host,
    repositoryPrefix: r.repositoryPrefix,
    hasCredential: r.credentialEncrypted !== null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "P2002"
  );
}

// ─── Registries ───────────────────────────────────────────────────────────────

export class AccountRegistryService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly crypto: TokenCrypto,
  ) {}

  async create(
    accountId: string,
    input: CreateRegistryInput,
  ): Promise<AccountRegistryView> {
    try {
      const row = await this.prisma.accountRegistry.create({
        data: {
          accountId,
          name: input.name,
          host: input.host,
          repositoryPrefix: input.repositoryPrefix ?? null,
          credentialEncrypted: input.credential
            ? this.crypto.encrypt(input.credential)
            : null,
        },
        select: REGISTRY_SELECT,
      });
      return toRegistryView(row);
    } catch (err) {
      if (isUniqueViolation(err))
        throw new ConflictError(`Registry "${input.name}" already exists`);
      throw err;
    }
  }

  async list(accountId: string): Promise<AccountRegistryView[]> {
    const rows = await this.prisma.accountRegistry.findMany({
      where: { accountId },
      select: REGISTRY_SELECT,
      orderBy: { name: "asc" },
    });
    return rows.map(toRegistryView);
  }

  async get(accountId: string, id: string): Promise<AccountRegistryView> {
    const row = await this.prisma.accountRegistry.findFirst({
      where: { id, accountId },
      select: REGISTRY_SELECT,
    });
    if (!row) throw new NotFoundError("Registry not found");
    return toRegistryView(row);
  }

  /**
   * The decrypted pull credential, for the registry client only. Never
   * returned through the API, logged or audited. Null when none is stored.
   */
  async getCredential(accountId: string, id: string): Promise<string | null> {
    const row = await this.prisma.accountRegistry.findFirst({
      where: { id, accountId },
      select: { credentialEncrypted: true },
    });
    if (!row) throw new NotFoundError("Registry not found");
    return row.credentialEncrypted === null
      ? null
      : this.crypto.decrypt(row.credentialEncrypted);
  }

  /**
   * Replaces the stored pull credential (encrypted like create); null clears
   * it. The value is never returned, logged or audited.
   */
  async updateCredential(
    accountId: string,
    id: string,
    credential: string | null,
  ): Promise<AccountRegistryView> {
    await this.get(accountId, id);
    const row = await this.prisma.accountRegistry.update({
      where: { id },
      data: {
        credentialEncrypted: credential
          ? this.crypto.encrypt(credential)
          : null,
      },
      select: REGISTRY_SELECT,
    });
    return toRegistryView(row);
  }

  async delete(accountId: string, id: string): Promise<void> {
    await this.get(accountId, id);
    const images = await this.prisma.accountImage.count({
      where: { registryId: id, accountId },
    });
    if (images > 0)
      throw new ConflictError(
        `Registry has ${images} image(s); delete them first`,
      );
    await this.prisma.accountRegistry.delete({ where: { id } });
  }
}

// ─── Images ───────────────────────────────────────────────────────────────────

export class AccountImageService {
  constructor(private readonly prisma: PrismaClient) {}

  async create(
    accountId: string,
    input: CreateImageInput,
  ): Promise<AccountImageView> {
    const registry = await this.prisma.accountRegistry.findFirst({
      where: { id: input.registryId, accountId },
      select: { id: true },
    });
    if (!registry) throw new NotFoundError("Registry not found");
    try {
      return await this.prisma.accountImage.create({
        data: {
          accountId,
          registryId: input.registryId,
          repository: input.repository,
          tag: input.tag,
          digest: input.digest ?? null,
          resolvedAt: input.resolvedAt ?? null,
          platformBaseVersion: input.platformBaseVersion ?? null,
        },
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw new ConflictError(
          `Image "${input.repository}:${input.tag}" already exists in this registry`,
        );
      throw err;
    }
  }

  async list(accountId: string): Promise<AccountImageView[]> {
    return this.prisma.accountImage.findMany({
      where: { accountId },
      orderBy: [{ repository: "asc" }, { tag: "asc" }],
    });
  }

  async get(accountId: string, id: string): Promise<AccountImageView> {
    const row = await this.prisma.accountImage.findFirst({
      where: { id, accountId },
    });
    if (!row) throw new NotFoundError("Image not found");
    return row;
  }

  /** Records a fresh resolution of the image's tag. */
  async updateResolution(
    accountId: string,
    id: string,
    input: ImageResolutionInput,
  ): Promise<AccountImageView> {
    await this.get(accountId, id);
    return this.prisma.accountImage.update({
      where: { id },
      data: {
        digest: input.digest,
        resolvedAt: input.resolvedAt,
        ...(input.platformBaseVersion !== undefined
          ? { platformBaseVersion: input.platformBaseVersion }
          : {}),
      },
    });
  }

  async delete(accountId: string, id: string): Promise<void> {
    await this.get(accountId, id);
    const agents = await this.prisma.agent.count({ where: { imageId: id } });
    if (agents > 0)
      throw new ConflictError(
        `Image is assigned to ${agents} agent(s); unassign it first`,
      );
    await this.prisma.accountImage.delete({ where: { id } });
  }
}
