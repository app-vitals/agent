/**
 * admin/src/test-support/fake-account-images.ts
 * In-memory doubles of AccountRegistryService and AccountImageService with
 * the same account scoping, errors and views, plus a registry-client double.
 */

import type {
  AccountImageView,
  AccountRegistryView,
  CreateImageInput,
  CreateRegistryInput,
  ImageResolutionInput,
} from "../account-images.ts";
import { ConflictError, NotFoundError } from "../errors.ts";
import type { ResolveDigestOptions } from "../registry-client.ts";

const NOW = new Date("2026-01-01T00:00:00.000Z");

export class FakeRegistries {
  readonly rows = new Map<
    string,
    AccountRegistryView & { credential: string | null }
  >();
  private seq = 0;

  async create(
    accountId: string,
    input: CreateRegistryInput,
  ): Promise<AccountRegistryView> {
    const id = `reg${++this.seq}`;
    const view: AccountRegistryView = {
      id,
      accountId,
      name: input.name,
      host: input.host,
      repositoryPrefix: input.repositoryPrefix ?? null,
      hasCredential: !!input.credential,
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.rows.set(id, { ...view, credential: input.credential ?? null });
    return view;
  }

  private view(r: AccountRegistryView & { credential: string | null }) {
    const { credential: _c, ...view } = r;
    return view;
  }

  async list(accountId: string): Promise<AccountRegistryView[]> {
    return [...this.rows.values()]
      .filter((r) => r.accountId === accountId)
      .map((r) => this.view(r));
  }

  async get(accountId: string, id: string): Promise<AccountRegistryView> {
    const r = this.rows.get(id);
    if (!r || r.accountId !== accountId)
      throw new NotFoundError("Registry not found");
    return this.view(r);
  }

  async getCredential(accountId: string, id: string): Promise<string | null> {
    await this.get(accountId, id);
    return this.rows.get(id)?.credential ?? null;
  }

  async updateCredential(
    accountId: string,
    id: string,
    credential: string | null,
  ): Promise<AccountRegistryView> {
    await this.get(accountId, id);
    const r = this.rows.get(id) as AccountRegistryView & {
      credential: string | null;
    };
    r.credential = credential;
    r.hasCredential = credential !== null;
    r.updatedAt = new Date(r.updatedAt.getTime() + 1000);
    return this.view(r);
  }

  constructor(private readonly images?: FakeImages) {}

  async delete(accountId: string, id: string): Promise<void> {
    await this.get(accountId, id);
    if (
      this.images &&
      [...this.images.rows.values()].some((i) => i.registryId === id)
    )
      throw new ConflictError("Registry has image(s); delete them first");
    this.rows.delete(id);
  }
}

export class FakeImages {
  readonly rows = new Map<string, AccountImageView>();
  /** Image ids reported as assigned to an agent (delete is refused). */
  readonly assigned = new Set<string>();
  private seq = 0;

  async create(
    accountId: string,
    input: CreateImageInput,
  ): Promise<AccountImageView> {
    const dup = [...this.rows.values()].some(
      (i) =>
        i.registryId === input.registryId &&
        i.repository === input.repository &&
        i.tag === input.tag,
    );
    if (dup) throw new ConflictError("Image already exists in this registry");
    const row: AccountImageView = {
      id: `img${++this.seq}`,
      accountId,
      registryId: input.registryId,
      repository: input.repository,
      tag: input.tag,
      digest: input.digest ?? null,
      resolvedAt: input.resolvedAt ?? null,
      scanStatus: "not_scanned",
      platformBaseVersion: input.platformBaseVersion ?? null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.rows.set(row.id, row);
    return row;
  }

  async list(accountId: string): Promise<AccountImageView[]> {
    return [...this.rows.values()].filter((i) => i.accountId === accountId);
  }

  async get(accountId: string, id: string): Promise<AccountImageView> {
    const r = this.rows.get(id);
    if (!r || r.accountId !== accountId)
      throw new NotFoundError("Image not found");
    return r;
  }

  async updateResolution(
    accountId: string,
    id: string,
    input: ImageResolutionInput,
  ): Promise<AccountImageView> {
    const cur = await this.get(accountId, id);
    const next = {
      ...cur,
      digest: input.digest,
      resolvedAt: input.resolvedAt,
      ...(input.platformBaseVersion !== undefined
        ? { platformBaseVersion: input.platformBaseVersion }
        : {}),
    };
    this.rows.set(id, next);
    return next;
  }

  async delete(accountId: string, id: string): Promise<void> {
    await this.get(accountId, id);
    if (this.assigned.has(id))
      throw new ConflictError("Image is assigned to agent(s)");
    this.rows.delete(id);
  }
}

export const FAKE_DIGEST = `sha256:${"a".repeat(64)}`;

export interface ResolveBehaviour {
  digest?: () => string;
  fail?: () => Error;
}

export interface ResolveDouble extends ResolveBehaviour {
  calls: ResolveDigestOptions[];
  resolveDigest: (opts: ResolveDigestOptions) => Promise<string>;
}

/** A registry-client double: resolves to `digest()` or throws `fail()`; both can change mid-test. */
export function makeResolveDouble(
  behaviour: ResolveBehaviour = {},
): ResolveDouble {
  const double: ResolveDouble = {
    ...behaviour,
    calls: [],
    resolveDigest: async (opts) => {
      double.calls.push(opts);
      if (double.fail) throw double.fail();
      return (double.digest ?? (() => FAKE_DIGEST))();
    },
  };
  return double;
}
