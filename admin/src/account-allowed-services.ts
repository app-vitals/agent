/**
 * admin/src/account-allowed-services.ts
 * Allowlist add-by-reference and agent services save-time validation (AENV-2.3).
 *
 * - AllowedServiceAdder resolves a (registry, repository, tag) reference to a
 *   digest through the registry client and stores it on the account allowlist.
 * - prepareServicesForSave validates a services document and rewrites every
 *   image to its approved entry's pinned reference (host/repository@digest),
 *   so a tag that moved after approval still runs the approved digest.
 * - SUGGESTED_SERVICES is a static list of common images; it approves nothing.
 */

import type {
  NormalizedService,
  ServicesValidationError,
} from "@app-vitals/agent-lib/services-validator";
import { validateServices } from "@app-vitals/agent-lib/services-validator";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  type AccountServiceAllowlist,
  type AllowedServiceView,
  imageMatchesAllowedService,
  type ServicesMap,
} from "./account-service-allowlist.ts";
import {
  BadGatewayError,
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import {
  NotFoundError as ImageNotFoundError,
  type RegistryCredential,
  RegistryError,
  type RegistryFetch,
  resolveDigest,
  UnsupportedRegistryError,
} from "./registry-client.ts";
import type { TokenCrypto } from "./token-crypto.ts";

// ─── Suggestions ──────────────────────────────────────────────────────────────

export interface SuggestedService {
  name: string;
  /** Registry host the suggestion lives on. */
  registryHost: string;
  repository: string;
  tag: string;
}

/** Common service images offered as starting points. Approves nothing. */
export const SUGGESTED_SERVICES: readonly SuggestedService[] = [
  {
    name: "Postgres",
    registryHost: "docker.io",
    repository: "postgres",
    tag: "16",
  },
  { name: "Redis", registryHost: "docker.io", repository: "redis", tag: "7" },
  { name: "MySQL", registryHost: "docker.io", repository: "mysql", tag: "8" },
  { name: "MongoDB", registryHost: "docker.io", repository: "mongo", tag: "7" },
  {
    name: "RabbitMQ",
    registryHost: "docker.io",
    repository: "rabbitmq",
    tag: "3",
  },
];

// ─── Add by reference ─────────────────────────────────────────────────────────

export interface AddByReferenceInput {
  registryId: string;
  repository: string;
  tag: string;
  approvedBy?: string | null;
  /**
   * The digest the approver was shown (admin UI confirm step). When set and
   * the tag now resolves elsewhere, the add fails with a conflict instead of
   * approving a digest nobody reviewed.
   */
  expectedDigest?: string;
}

/** A reference resolved to its digest; nothing is stored. */
export interface ResolvedReference {
  registryHost: string;
  repository: string;
  tag: string;
  digest: string;
}

export interface AllowedServiceAdderDeps {
  prisma: Pick<PrismaClient, "accountRegistry">;
  allowlist: Pick<AccountServiceAllowlist, "add">;
  crypto: Pick<TokenCrypto, "decrypt">;
  /** Injected so tests pass a double. */
  fetch: RegistryFetch;
}

/** The stored credential is "username:password"; anything else is anonymous. */
function parseCredential(plain: string): RegistryCredential | undefined {
  const i = plain.indexOf(":");
  if (i <= 0) return undefined;
  return { username: plain.slice(0, i), password: plain.slice(i + 1) };
}

export class AllowedServiceAdder {
  constructor(private readonly deps: AllowedServiceAdderDeps) {}

  /** Resolves a reference to its current digest and stores nothing. */
  async resolve(
    accountId: string,
    input: AddByReferenceInput,
  ): Promise<ResolvedReference> {
    const registry = await this.deps.prisma.accountRegistry.findFirst({
      where: { id: input.registryId, accountId },
      select: { host: true, credentialEncrypted: true },
    });
    if (!registry) throw new NotFoundError("Registry not found");
    const credential = registry.credentialEncrypted
      ? parseCredential(this.deps.crypto.decrypt(registry.credentialEncrypted))
      : undefined;
    let digest: string;
    try {
      digest = await resolveDigest({
        registry: registry.host,
        repository: input.repository,
        tag: input.tag,
        ...(credential ? { credential } : {}),
        fetch: this.deps.fetch,
      });
    } catch (err) {
      if (err instanceof ImageNotFoundError)
        throw new NotFoundError(err.message);
      if (err instanceof UnsupportedRegistryError)
        throw new UnprocessableEntityError(err.message);
      if (err instanceof RegistryError) throw new BadGatewayError(err.message);
      throw err;
    }
    return {
      registryHost: registry.host,
      repository: input.repository,
      tag: input.tag,
      digest,
    };
  }

  async add(
    accountId: string,
    input: AddByReferenceInput,
  ): Promise<AllowedServiceView> {
    const { digest } = await this.resolve(accountId, input);
    if (input.expectedDigest !== undefined && input.expectedDigest !== digest) {
      throw new ConflictError(
        `Tag "${input.tag}" now resolves to a different digest than the one reviewed; review it again`,
      );
    }
    return this.deps.allowlist.add(accountId, {
      registryId: input.registryId,
      repository: input.repository,
      tag: input.tag,
      digest,
      approvedBy: input.approvedBy ?? null,
    });
  }
}

// ─── Services save ────────────────────────────────────────────────────────────

/** An allowlist entry with its registry host, as the save check needs it. */
export interface AllowlistEntryWithHost {
  repository: string;
  tag: string;
  digest: string;
  registryHost: string;
  approvedAt: Date;
}

export interface ServicesRejectionAction {
  type: "add_to_allowlist";
  image: string;
}

export interface ServicesRejection {
  error: string;
  code: string;
  /** Present for image_not_allowlisted. */
  image?: string;
  action?: ServicesRejectionAction;
  /** Present for validator failures; each names its service and key. */
  errors?: ServicesValidationError[];
}

export interface PreparedServicesOk {
  ok: true;
  services: ServicesMap;
}

export interface PreparedServicesRejected {
  ok: false;
  rejection: ServicesRejection;
}

export type PreparedServices = PreparedServicesOk | PreparedServicesRejected;

/** The pinned reference services run at: host/repository@digest. */
export function pinnedReference(entry: AllowlistEntryWithHost): string {
  return `${entry.registryHost}/${entry.repository}@${entry.digest}`;
}

/**
 * The entry an image refers to. An image naming a digest prefers that entry;
 * otherwise the most recently approved entry for the reference wins.
 */
export function findApprovedEntry(
  image: string,
  entries: readonly AllowlistEntryWithHost[],
): AllowlistEntryWithHost | undefined {
  const matches = entries.filter((e) =>
    imageMatchesAllowedService(image, e, e.registryHost),
  );
  matches.sort((a, b) => {
    const da = image.includes(a.digest) ? 0 : 1;
    const db = image.includes(b.digest) ? 0 : 1;
    if (da !== db) return da - db;
    return b.approvedAt.getTime() - a.approvedAt.getTime();
  });
  return matches[0];
}

function toStoredService(
  s: NormalizedService,
  image: string,
): ServicesMap[string] {
  const { name: _name, ...rest } = s;
  return { ...rest, image };
}

/**
 * Validates a services document and checks every image against the account
 * allowlist. Pure: the caller supplies the account's entries.
 */
export function prepareServicesForSave(
  yamlText: string,
  entries: readonly AllowlistEntryWithHost[],
): PreparedServices {
  const result = validateServices(yamlText);
  if (!result.ok) {
    return {
      ok: false,
      rejection: {
        error: result.errors.map((e) => e.message).join("; "),
        code: "invalid_services",
        errors: result.errors,
      },
    };
  }
  const stored: ServicesMap = {};
  for (const service of result.services) {
    const entry = findApprovedEntry(service.image, entries);
    if (!entry) {
      return {
        ok: false,
        rejection: {
          error: `Image "${service.image}" (service "${service.name}") is not on the account allowlist`,
          code: "image_not_allowlisted",
          image: service.image,
          action: { type: "add_to_allowlist", image: service.image },
        },
      };
    }
    stored[service.name] = toStoredService(service, pinnedReference(entry));
  }
  return { ok: true, services: stored };
}
