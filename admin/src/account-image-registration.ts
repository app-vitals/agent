/**
 * admin/src/account-image-registration.ts
 * Registers an image for an account (AENV-1.3): checks the registry is on the
 * account's list, resolves the entered tag to a digest through the registry
 * client, and only then stores the image. A failed resolution stores nothing.
 * The same resolution backs the re-resolve action.
 *
 * The registry pull credential is decrypted only here, handed to the registry
 * client and dropped. Registry client failures are mapped to API errors with
 * fixed messages so no credential can reach a response, log line or audit row.
 */

import type {
  AccountImageService,
  AccountImageView,
  AccountRegistryService,
  AccountRegistryView,
} from "./account-images.ts";
import { BadGatewayError, UnprocessableEntityError } from "./errors.ts";
import {
  type RegistryCredential,
  RegistryError,
  NotFoundError as RegistryImageNotFoundError,
  type ResolveDigestOptions,
  UnsupportedRegistryError,
} from "./registry-client.ts";

export interface RegisterImageInput {
  registryId: string;
  repository: string;
  /** The tag as entered. */
  tag: string;
}

export interface ImageBaseVersionTarget {
  registry: string;
  repository: string;
  digest: string;
  credential?: RegistryCredential;
}

export interface AccountImageRegistrationDeps {
  registries: Pick<AccountRegistryService, "get" | "getCredential">;
  images: Pick<AccountImageService, "create" | "get" | "updateResolution">;
  /** The registry client's resolveDigest (a double in tests). */
  resolveDigest: (opts: ResolveDigestOptions) => Promise<string>;
  fetch: ResolveDigestOptions["fetch"];
  /**
   * Reads the platform base version baked into the image, when it can be
   * read. Absent or null leaves the version unset; a failure is ignored.
   */
  readBaseVersion?: (target: ImageBaseVersionTarget) => Promise<string | null>;
  now?: () => Date;
}

/** "user:secret" splits at the first colon; a bare secret uses a fixed user. */
export function parseRegistryCredential(raw: string): RegistryCredential {
  const i = raw.indexOf(":");
  if (i < 0) return { username: "token", password: raw };
  return { username: raw.slice(0, i), password: raw.slice(i + 1) };
}

export class AccountImageRegistration {
  constructor(private readonly deps: AccountImageRegistrationDeps) {}

  async register(
    accountId: string,
    input: RegisterImageInput,
  ): Promise<AccountImageView> {
    const registry = await this.deps.registries.get(
      accountId,
      input.registryId,
    );
    assertRepositoryAllowed(registry, input.repository);
    const resolution = await this.resolve(
      accountId,
      registry,
      input.repository,
      input.tag,
    );
    return this.deps.images.create(accountId, {
      registryId: registry.id,
      repository: input.repository,
      tag: input.tag,
      digest: resolution.digest,
      resolvedAt: resolution.resolvedAt,
      platformBaseVersion: resolution.platformBaseVersion,
    });
  }

  /** Resolves the stored tag again and records the new digest. */
  async reResolve(
    accountId: string,
    imageId: string,
  ): Promise<AccountImageView> {
    const image = await this.deps.images.get(accountId, imageId);
    const registry = await this.deps.registries.get(
      accountId,
      image.registryId,
    );
    const resolution = await this.resolve(
      accountId,
      registry,
      image.repository,
      image.tag,
    );
    return this.deps.images.updateResolution(accountId, imageId, {
      digest: resolution.digest,
      resolvedAt: resolution.resolvedAt,
      ...(resolution.platformBaseVersion !== null
        ? { platformBaseVersion: resolution.platformBaseVersion }
        : {}),
    });
  }

  private async resolve(
    accountId: string,
    registry: AccountRegistryView,
    repository: string,
    tag: string,
  ): Promise<{
    digest: string;
    resolvedAt: Date;
    platformBaseVersion: string | null;
  }> {
    const raw = registry.hasCredential
      ? await this.deps.registries.getCredential(accountId, registry.id)
      : null;
    const credential = raw ? parseRegistryCredential(raw) : undefined;
    let digest: string;
    try {
      digest = await this.deps.resolveDigest({
        registry: registry.host,
        repository,
        tag,
        fetch: this.deps.fetch,
        ...(credential ? { credential } : {}),
      });
    } catch (err) {
      throw mapRegistryError(err, registry.host);
    }
    let platformBaseVersion: string | null = null;
    if (this.deps.readBaseVersion) {
      try {
        platformBaseVersion = await this.deps.readBaseVersion({
          registry: registry.host,
          repository,
          digest,
          ...(credential ? { credential } : {}),
        });
      } catch {
        platformBaseVersion = null;
      }
    }
    return {
      digest,
      resolvedAt: (this.deps.now ?? (() => new Date()))(),
      platformBaseVersion,
    };
  }
}

function assertRepositoryAllowed(
  registry: AccountRegistryView,
  repository: string,
): void {
  const prefix = registry.repositoryPrefix;
  if (prefix && repository !== prefix && !repository.startsWith(`${prefix}/`)) {
    throw new UnprocessableEntityError(
      `Repository must be under "${prefix}" for registry "${registry.name}"`,
    );
  }
}

/** Fixed messages only: never forward the client's text or the credential. */
function mapRegistryError(err: unknown, host: string): Error {
  if (err instanceof UnsupportedRegistryError) {
    return new UnprocessableEntityError(
      `Registry host "${host}" is not supported. Supported: ${err.supported.join(", ")}`,
    );
  }
  if (err instanceof RegistryImageNotFoundError) {
    return new UnprocessableEntityError(
      "Image or tag not found in the registry",
    );
  }
  if (err instanceof RegistryError) {
    return err.status === 401 || err.status === 403
      ? new UnprocessableEntityError(
          "The registry rejected the request; check the registry credential",
        )
      : new BadGatewayError(
          "The registry could not be reached or answered with an error",
        );
  }
  return new BadGatewayError("The registry could not be reached");
}
