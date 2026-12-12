import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { PrismaAccountImageSource } from "./account-image-source.ts";
import type { TokenCrypto } from "./token-crypto.ts";

const crypto: TokenCrypto = {
  encrypt: (s) => `enc:${s}`,
  decrypt: (s) => s.replace(/^enc:/, ""),
};

function prismaWith(image: unknown): PrismaClient {
  return {
    agent: { findUnique: async () => (image === undefined ? null : { image }) },
  } as unknown as PrismaClient;
}

describe("PrismaAccountImageSource", () => {
  it("returns null for an unknown agent or no assignment", async () => {
    expect(
      await new PrismaAccountImageSource(prismaWith(undefined), crypto).get(
        "a",
      ),
    ).toBeNull();
    expect(
      await new PrismaAccountImageSource(prismaWith(null), crypto).get("a"),
    ).toBeNull();
  });

  it("qualifies the repository with the host and decrypts the credential", async () => {
    const src = new PrismaAccountImageSource(
      prismaWith({
        repository: "team/agent",
        digest: "sha256:abc",
        registry: {
          host: "registry.example",
          credentialEncrypted: "enc:user:pw:with:colons",
        },
      }),
      crypto,
    );
    expect(await src.get("a")).toEqual({
      repository: "registry.example/team/agent",
      digest: "sha256:abc",
      pullCredential: {
        registry: "registry.example",
        username: "user",
        password: "pw:with:colons",
      },
    });
  });

  it("treats a bare credential as a token and keeps a host-qualified repository", async () => {
    const src = new PrismaAccountImageSource(
      prismaWith({
        repository: "registry.example/team/agent",
        digest: "sha256:abc",
        registry: { host: "registry.example", credentialEncrypted: "enc:tok" },
      }),
      crypto,
    );
    const got = await src.get("a");
    expect(got?.repository).toBe("registry.example/team/agent");
    expect(got?.pullCredential).toMatchObject({
      username: "token",
      password: "tok",
    });
  });

  it("omits the credential when the registry has none", async () => {
    const src = new PrismaAccountImageSource(
      prismaWith({
        repository: "team/agent",
        digest: "sha256:abc",
        registry: { host: "registry.example", credentialEncrypted: null },
      }),
      null,
    );
    expect((await src.get("a"))?.pullCredential).toBeUndefined();
  });

  it("throws without a digest, or with a credential and no key", async () => {
    const noDigest = prismaWith({
      repository: "r",
      digest: null,
      registry: { host: "h", credentialEncrypted: null },
    });
    await expect(
      new PrismaAccountImageSource(noDigest, crypto).get("a"),
    ).rejects.toThrow(/digest/);
    const noKey = prismaWith({
      repository: "r",
      digest: "sha256:a",
      registry: { host: "h", credentialEncrypted: "enc:x" },
    });
    await expect(
      new PrismaAccountImageSource(noKey, null).get("a"),
    ).rejects.toThrow(/encryption key/);
  });
});
