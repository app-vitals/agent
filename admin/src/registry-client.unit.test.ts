import { describe, expect, test } from "bun:test";
import {
  NotFoundError,
  RegistryError,
  type RegistryFetch,
  resolveDigest,
  UnsupportedRegistryError,
} from "./registry-client.ts";

const INDEX_DIGEST = `sha256:${"a".repeat(64)}`;
const SINGLE_DIGEST = `sha256:${"b".repeat(64)}`;
const SECRET = "s3cret-pat-value";

interface Call {
  url: string;
  headers: Record<string, string>;
}

/** Recorded-response fixture client: no network. */
function fixtureFetch(
  routes: Record<string, () => Response>,
  calls: Call[] = [],
): RegistryFetch {
  return async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    for (const [prefix, make] of Object.entries(routes)) {
      if (url.startsWith(prefix)) return make();
    }
    return new Response("unexpected", { status: 500 });
  };
}

const tokenOk = () => Response.json({ token: "tok-123" });
const manifest = (digest: string) => () =>
  new Response("{}", {
    status: 200,
    headers: {
      "docker-content-digest": digest,
      "content-type": "application/vnd.oci.image.index.v1+json",
    },
  });

describe("resolveDigest", () => {
  test("GHCR anonymous: token without credentials, returns digest", async () => {
    const calls: Call[] = [];
    const digest = await resolveDigest({
      registry: "ghcr.io",
      repository: "app-vitals/agent",
      tag: "1.0.0",
      fetch: fixtureFetch(
        {
          "https://ghcr.io/token": tokenOk,
          "https://ghcr.io/v2/app-vitals/agent/manifests/1.0.0":
            manifest(INDEX_DIGEST),
        },
        calls,
      ),
    });
    expect(digest).toBe(INDEX_DIGEST);
    expect(calls[0]?.headers.Authorization).toBeUndefined();
    expect(calls[1]?.headers.Authorization).toBe("Bearer tok-123");
  });

  test("GHCR with credential sends basic auth to the token endpoint", async () => {
    const calls: Call[] = [];
    await resolveDigest({
      registry: "ghcr.io",
      repository: "app-vitals/agent",
      tag: "latest",
      credential: { username: "bot", password: SECRET },
      fetch: fixtureFetch(
        {
          "https://ghcr.io/token": tokenOk,
          "https://ghcr.io/v2/": manifest(INDEX_DIGEST),
        },
        calls,
      ),
    });
    const expected = `Basic ${Buffer.from(`bot:${SECRET}`).toString("base64")}`;
    expect(calls[0]?.headers.Authorization).toBe(expected);
    expect(calls[1]?.headers.Authorization).toBe("Bearer tok-123");
  });

  test("Docker Hub: uses auth.docker.io and registry-1, adds library/ prefix", async () => {
    const calls: Call[] = [];
    const digest = await resolveDigest({
      registry: "docker.io",
      repository: "node",
      tag: "22",
      fetch: fixtureFetch(
        {
          "https://auth.docker.io/token": tokenOk,
          "https://registry-1.docker.io/v2/library/node/manifests/22":
            manifest(SINGLE_DIGEST),
        },
        calls,
      ),
    });
    expect(digest).toBe(SINGLE_DIGEST);
    expect(calls[0]?.url).toContain("scope=repository%3Alibrary%2Fnode%3Apull");
  });

  test("Docker Hub with credential and registry-1 alias host", async () => {
    const calls: Call[] = [];
    await resolveDigest({
      registry: "registry-1.docker.io",
      repository: "acme/tool",
      tag: "v1",
      credential: { username: "u", password: SECRET },
      fetch: fixtureFetch(
        {
          "https://auth.docker.io/token": tokenOk,
          "https://registry-1.docker.io/v2/acme/tool/": manifest(INDEX_DIGEST),
        },
        calls,
      ),
    });
    expect(calls[0]?.headers.Authorization).toStartWith("Basic ");
  });

  test("multi-arch: requests index media types and returns the index digest", async () => {
    const calls: Call[] = [];
    const digest = await resolveDigest({
      registry: "ghcr.io",
      repository: "app-vitals/agent",
      tag: "multi",
      fetch: fixtureFetch(
        {
          "https://ghcr.io/token": tokenOk,
          "https://ghcr.io/v2/": manifest(INDEX_DIGEST),
        },
        calls,
      ),
    });
    expect(digest).toBe(INDEX_DIGEST);
    const accept = calls[1]?.headers.Accept ?? "";
    expect(accept).toContain("application/vnd.oci.image.index.v1+json");
    expect(accept).toContain(
      "application/vnd.docker.distribution.manifest.list.v2+json",
    );
  });

  test("falls back to hashing the body when the digest header is absent", async () => {
    const body = '{"schemaVersion":2}';
    const expected = `sha256:${new Bun.CryptoHasher("sha256").update(body).digest("hex")}`;
    const digest = await resolveDigest({
      registry: "ghcr.io",
      repository: "a/b",
      tag: "t",
      fetch: fixtureFetch({
        "https://ghcr.io/token": tokenOk,
        "https://ghcr.io/v2/": () => new Response(body, { status: 200 }),
      }),
    });
    expect(digest).toBe(expected);
  });

  test("unsupported registry throws UnsupportedRegistryError naming the supported set", async () => {
    const err = await resolveDigest({
      registry: "123.dkr.ecr.us-east-1.amazonaws.com",
      repository: "a/b",
      tag: "t",
      fetch: fixtureFetch({}),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(UnsupportedRegistryError);
    expect(err.message).toContain("ghcr.io");
    expect(err.message).toContain("docker.io");
  });

  test("unknown tag throws NotFoundError", async () => {
    const err = await resolveDigest({
      registry: "ghcr.io",
      repository: "a/b",
      tag: "nope",
      fetch: fixtureFetch({
        "https://ghcr.io/token": tokenOk,
        "https://ghcr.io/v2/": () => new Response("{}", { status: 404 }),
      }),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
  });

  test("rejected credential: RegistryError never contains the credential", async () => {
    const err = await resolveDigest({
      registry: "ghcr.io",
      repository: "a/b",
      tag: "t",
      credential: { username: "bot", password: SECRET },
      fetch: fixtureFetch({
        "https://ghcr.io/token": () => new Response("denied", { status: 401 }),
      }),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(RegistryError);
    expect(err.status).toBe(401);
    expect(err.message).not.toContain(SECRET);
    expect(err.message).not.toContain("bot");
    expect(String(err.stack)).not.toContain(SECRET);
  });

  test("manifest 5xx and malformed digest raise RegistryError without secrets", async () => {
    const base = {
      registry: "ghcr.io",
      repository: "a/b",
      tag: "t",
      credential: { username: "bot", password: SECRET },
    };
    const e1 = await resolveDigest({
      ...base,
      fetch: fixtureFetch({
        "https://ghcr.io/token": tokenOk,
        "https://ghcr.io/v2/": () => new Response("x", { status: 503 }),
      }),
    }).catch((e) => e);
    expect(e1).toBeInstanceOf(RegistryError);
    const e2 = await resolveDigest({
      ...base,
      fetch: fixtureFetch({
        "https://ghcr.io/token": tokenOk,
        "https://ghcr.io/v2/": manifest("not-a-digest"),
      }),
    }).catch((e) => e);
    expect(e2).toBeInstanceOf(RegistryError);
    expect(e2.message).not.toContain(SECRET);
  });
});
