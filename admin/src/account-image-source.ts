/**
 * admin/src/account-image-source.ts
 * Reads an agent's assigned account image (AENV-1.4) for the provisioner.
 *
 * The registry credential is decrypted here and handed to the provisioner,
 * which writes it only into the per-agent pull Secret. An assigned image with
 * no resolved digest throws: running a different image silently is worse than
 * failing that one agent.
 */

import type { PrismaClient } from "../prisma/client/client.ts";
import type {
  AccountImageSource,
  AssignedAccountImage,
} from "./agent-image-map.ts";
import type { TokenCrypto } from "./token-crypto.ts";

/** A stored credential is `username:password`, or a bare token. */
function parseCredential(raw: string): { username: string; password: string } {
  const i = raw.indexOf(":");
  return i > 0
    ? { username: raw.slice(0, i), password: raw.slice(i + 1) }
    : { username: "token", password: raw };
}

export class PrismaAccountImageSource implements AccountImageSource {
  constructor(
    private readonly prisma: PrismaClient,
    /** Null when no encryption key is configured: a credential cannot be read. */
    private readonly crypto: TokenCrypto | null,
  ) {}

  async get(agentId: string): Promise<AssignedAccountImage | null> {
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: {
        image: {
          select: {
            repository: true,
            digest: true,
            registry: { select: { host: true, credentialEncrypted: true } },
          },
        },
      },
    });
    const image = agent?.image;
    if (!image) return null;
    if (!image.digest) {
      throw new Error(
        `Assigned image ${image.repository} has no resolved digest`,
      );
    }
    const { host, credentialEncrypted } = image.registry;
    const repository = image.repository.startsWith(`${host}/`)
      ? image.repository
      : `${host}/${image.repository}`;
    if (credentialEncrypted === null) {
      return { repository, digest: image.digest };
    }
    if (!this.crypto) {
      throw new Error(
        "Registry has a pull credential but no encryption key is configured",
      );
    }
    return {
      repository,
      digest: image.digest,
      pullCredential: {
        registry: host,
        ...parseCredential(this.crypto.decrypt(credentialEncrypted)),
      },
    };
  }
}
