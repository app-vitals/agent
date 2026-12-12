/**
 * admin/src/account-service-allowlist.ts
 * Service allowlist (AENV-2.1): the images an account approves for agent
 * services blocks, scoped by accountId. Each entry records the tag as entered
 * and the digest it resolved to; services run at that digest.
 *
 * Duplicate (repository, digest) entries in one account are refused with a
 * ConflictError. Removing an entry that an agent's services map still refers
 * to is refused, naming the agents.
 */

import type { PrismaClient } from "../prisma/client/client.ts";
import type { ScanStatus } from "./account-images.ts";
import { ConflictError, NotFoundError } from "./errors.ts";

export { SCAN_STATUSES } from "./account-images.ts";

export interface AddAllowedServiceInput {
  registryId: string;
  repository: string;
  /** The tag as entered. */
  tag: string;
  /** The digest the tag resolved to. */
  digest: string;
  approvedBy?: string | null;
  approvedAt?: Date;
}

export interface AllowedServiceView {
  id: string;
  accountId: string;
  registryId: string;
  repository: string;
  tag: string;
  digest: string;
  scanStatus: string;
  approvedAt: Date;
  approvedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The fields of an entry the image-reference match needs. */
export interface AllowedServiceRef {
  repository: string;
  tag: string;
  digest: string;
}

/** A normalized services map: { [serviceName]: { image, ... } }. */
export type ServicesMap = Record<string, { image: string } & object>;

/** The accepted image strings for an entry, with and without the host. */
export function allowedServiceReferences(
  entry: AllowedServiceRef,
  registryHost: string,
): string[] {
  const bases = [entry.repository, `${registryHost}/${entry.repository}`];
  const out: string[] = [];
  for (const base of bases) {
    out.push(`${base}:${entry.tag}`, `${base}:${entry.tag}@${entry.digest}`);
    out.push(`${base}@${entry.digest}`);
  }
  return out;
}

/** True when an image string refers to the allowlist entry. */
export function imageMatchesAllowedService(
  image: unknown,
  entry: AllowedServiceRef,
  registryHost: string,
): boolean {
  if (typeof image !== "string") return false;
  return allowedServiceReferences(entry, registryHost).includes(image.trim());
}

/**
 * The service names in a stored services value that use the entry. Tolerates
 * malformed JSON (non-object, non-object members, non-string image).
 */
export function servicesUsingAllowedService(
  services: unknown,
  entry: AllowedServiceRef,
  registryHost: string,
): string[] {
  if (typeof services !== "object" || services === null) return [];
  if (Array.isArray(services)) return [];
  const names: string[] = [];
  for (const [name, def] of Object.entries(services)) {
    if (typeof def !== "object" || def === null) continue;
    if (
      imageMatchesAllowedService(
        (def as { image?: unknown }).image,
        entry,
        registryHost,
      )
    )
      names.push(name);
  }
  return names;
}

/** Narrow stored JSON to a services map, or null when absent or malformed. */
export function toServicesMap(value: unknown): ServicesMap | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  return value as ServicesMap;
}

export function toAllowedServiceView(
  r: AllowedServiceView,
): AllowedServiceView {
  return {
    id: r.id,
    accountId: r.accountId,
    registryId: r.registryId,
    repository: r.repository,
    tag: r.tag,
    digest: r.digest,
    scanStatus: r.scanStatus as ScanStatus,
    approvedAt: r.approvedAt,
    approvedBy: r.approvedBy,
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

export class AccountServiceAllowlist {
  constructor(private readonly prisma: PrismaClient) {}

  async add(
    accountId: string,
    input: AddAllowedServiceInput,
  ): Promise<AllowedServiceView> {
    const registry = await this.prisma.accountRegistry.findFirst({
      where: { id: input.registryId, accountId },
      select: { id: true },
    });
    if (!registry) throw new NotFoundError("Registry not found");
    const duplicate = await this.prisma.accountAllowedService.findFirst({
      where: { accountId, repository: input.repository, digest: input.digest },
      select: { id: true },
    });
    if (duplicate) throw duplicateError(input);
    try {
      const row = await this.prisma.accountAllowedService.create({
        data: {
          accountId,
          registryId: input.registryId,
          repository: input.repository,
          tag: input.tag,
          digest: input.digest,
          approvedBy: input.approvedBy ?? null,
          ...(input.approvedAt ? { approvedAt: input.approvedAt } : {}),
        },
      });
      return toAllowedServiceView(row);
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicateError(input);
      throw err;
    }
  }

  async list(accountId: string): Promise<AllowedServiceView[]> {
    const rows = await this.prisma.accountAllowedService.findMany({
      where: { accountId },
      orderBy: [{ repository: "asc" }, { tag: "asc" }],
    });
    return rows.map(toAllowedServiceView);
  }

  async get(accountId: string, id: string): Promise<AllowedServiceView> {
    const row = await this.prisma.accountAllowedService.findFirst({
      where: { id, accountId },
    });
    if (!row) throw new NotFoundError("Allowed service not found");
    return toAllowedServiceView(row);
  }

  async remove(accountId: string, id: string): Promise<void> {
    const entry = await this.prisma.accountAllowedService.findFirst({
      where: { id, accountId },
      include: { registry: { select: { host: true } } },
    });
    if (!entry) throw new NotFoundError("Allowed service not found");
    const agents = await this.prisma.agent.findMany({
      where: { accountId },
      select: { name: true, services: true },
    });
    const users = agents
      .filter(
        (a) =>
          servicesUsingAllowedService(a.services, entry, entry.registry.host)
            .length > 0,
      )
      .map((a) => a.name);
    if (users.length > 0)
      throw new ConflictError(
        `Allowed service "${entry.repository}:${entry.tag}" is used by agent(s): ${users.join(", ")}`,
      );
    await this.prisma.accountAllowedService.delete({ where: { id } });
  }

  /** An agent's stored services map, or null when it has none. */
  async getAgentServices(
    accountId: string,
    agentId: string,
  ): Promise<ServicesMap | null> {
    const agent = await this.prisma.agent.findFirst({
      where: { id: agentId, accountId },
      select: { services: true },
    });
    if (!agent) throw new NotFoundError("Agent not found");
    return toServicesMap(agent.services);
  }
}

function duplicateError(input: AddAllowedServiceInput): ConflictError {
  return new ConflictError(
    `"${input.repository}" at digest ${input.digest} is already on the allowlist`,
  );
}
