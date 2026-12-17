/**
 * admin/src/registry-client.ts
 * Resolves an image reference (registry, repository, tag) to a manifest digest
 * via the OCI registry HTTP API. Supports GitHub Container Registry and Docker
 * Hub, anonymously or with a read-only credential. The HTTP client is injected.
 *
 * A multi-arch tag resolves to the manifest list (index) digest, because the
 * digest the registry reports for the tag is the digest of whatever the tag
 * points at; we request the index media types so the registry never
 * down-converts to a single platform manifest.
 */

export type RegistryFetch = (
  url: string,
  init?: RegistryRequestInit,
) => Promise<Response>;

export interface RegistryRequestInit {
  method?: string;
  headers?: Record<string, string>;
}

/** Read-only pull credential. Never logged or placed in error messages. */
export interface RegistryCredential {
  username: string;
  password: string;
}

export interface ResolveDigestOptions {
  /** Registry host, e.g. "ghcr.io", "docker.io" or "registry-1.docker.io". */
  registry: string;
  /** Repository path, e.g. "app-vitals/agent" or "library/node". */
  repository: string;
  tag: string;
  credential?: RegistryCredential;
  fetch: RegistryFetch;
}

export const SUPPORTED_REGISTRIES: readonly string[] = ["ghcr.io", "docker.io"];

export class UnsupportedRegistryError extends Error {
  readonly registry: string;
  readonly supported: readonly string[];
  constructor(registry: string) {
    super(
      `Unsupported registry "${registry}". Supported registries: ${SUPPORTED_REGISTRIES.join(", ")}`,
    );
    this.name = "UnsupportedRegistryError";
    this.registry = registry;
    this.supported = SUPPORTED_REGISTRIES;
  }
}

export class NotFoundError extends Error {
  constructor(registry: string, repository: string, tag: string) {
    super(`Image not found: ${registry}/${repository}:${tag}`);
    this.name = "NotFoundError";
  }
}

/** Token exchange or manifest request rejected, or an unexpected response. */
export class RegistryError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "RegistryError";
    this.status = status;
  }
}

interface RegistryEndpoints {
  host: string;
  tokenUrl: (repository: string) => string;
}

const ENDPOINTS: Record<string, RegistryEndpoints> = {
  "ghcr.io": {
    host: "ghcr.io",
    tokenUrl: (repo) =>
      `https://ghcr.io/token?service=ghcr.io&scope=${encodeURIComponent(`repository:${repo}:pull`)}`,
  },
  "docker.io": {
    host: "registry-1.docker.io",
    tokenUrl: (repo) =>
      `https://auth.docker.io/token?service=registry.docker.io&scope=${encodeURIComponent(`repository:${repo}:pull`)}`,
  },
};

const ALIASES: Record<string, string> = {
  "registry-1.docker.io": "docker.io",
  "index.docker.io": "docker.io",
};

const MANIFEST_ACCEPT: string = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

function basicAuth(credential: RegistryCredential): string {
  return `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString("base64")}`;
}

async function fetchToken(
  endpoints: RegistryEndpoints,
  opts: ResolveDigestOptions,
  repository: string,
): Promise<string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.credential) headers.Authorization = basicAuth(opts.credential);
  const res = await opts.fetch(endpoints.tokenUrl(repository), { headers });
  if (!res.ok) {
    throw new RegistryError(
      `Token exchange with ${opts.registry} failed (HTTP ${res.status})${opts.credential ? " using the supplied credential" : ""}`,
      res.status,
    );
  }
  const body = (await res.json()) as { token?: string; access_token?: string };
  const token = body.token ?? body.access_token;
  if (!token) {
    throw new RegistryError(
      `Token exchange with ${opts.registry} returned no token`,
      res.status,
    );
  }
  return token;
}

async function sha256Digest(res: Response): Promise<string> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return `sha256:${hash}`;
}

export async function resolveDigest(
  opts: ResolveDigestOptions,
): Promise<string> {
  const key = ALIASES[opts.registry] ?? opts.registry;
  const endpoints = ENDPOINTS[key];
  if (!endpoints) throw new UnsupportedRegistryError(opts.registry);

  // Docker Hub official images live under the implicit "library/" namespace.
  const repository =
    key === "docker.io" && !opts.repository.includes("/")
      ? `library/${opts.repository}`
      : opts.repository;

  const token = await fetchToken(endpoints, opts, repository);
  const url = `https://${endpoints.host}/v2/${repository}/manifests/${encodeURIComponent(opts.tag)}`;
  const res = await opts.fetch(url, {
    method: "GET",
    headers: { Accept: MANIFEST_ACCEPT, Authorization: `Bearer ${token}` },
  });

  if (res.status === 404) {
    throw new NotFoundError(key, repository, opts.tag);
  }
  if (!res.ok) {
    throw new RegistryError(
      `Manifest request to ${opts.registry} failed (HTTP ${res.status})`,
      res.status,
    );
  }

  const header = res.headers.get("docker-content-digest");
  const digest = header ?? (await sha256Digest(res));
  if (!DIGEST_PATTERN.test(digest)) {
    throw new RegistryError(
      `${opts.registry} returned a malformed digest`,
      res.status,
    );
  }
  return digest;
}
