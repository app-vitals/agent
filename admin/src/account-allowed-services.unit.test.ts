/**
 * admin/src/account-allowed-services.unit.test.ts
 * Services save-time validation, digest pinning and add-by-reference (AENV-2.3).
 */

import { describe, expect, it } from "bun:test";
import {
  AllowedServiceAdder,
  type AllowlistEntryWithHost,
  findApprovedEntry,
  pinnedReference,
  prepareServicesForSave,
  SUGGESTED_SERVICES,
} from "./account-allowed-services.ts";
import type { AllowedServiceView } from "./account-service-allowlist.ts";
import {
  BadGatewayError,
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";

const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;

function entry(
  over: Partial<AllowlistEntryWithHost> = {},
): AllowlistEntryWithHost {
  return {
    repository: "postgres",
    tag: "16",
    digest: D1,
    registryHost: "docker.io",
    approvedAt: new Date("2026-01-01"),
    ...over,
  };
}

const doc = (image: string, extra = "") =>
  `services:\n  db:\n    image: ${image}\n${extra}`;

describe("prepareServicesForSave", () => {
  it("pins an allowlisted image to the approved digest", () => {
    const r = prepareServicesForSave(doc("postgres:16"), [entry()]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.services.db?.image).toBe(`docker.io/postgres@${D1}`);
    expect(pinnedReference(entry())).toBe(`docker.io/postgres@${D1}`);
  });

  it("runs the approved digest whatever tag the block names", () => {
    // The entry approved tag 16; an image naming the host form still resolves
    // to the approved digest, never to what the tag points at now.
    const r = prepareServicesForSave(doc("docker.io/postgres:16"), [entry()]);
    expect(r.ok && r.services.db?.image).toBe(`docker.io/postgres@${D1}`);
  });

  it("rejects a non-allowlisted image naming it with an add action", () => {
    const r = prepareServicesForSave(doc("redis:7"), [entry()]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejection.code).toBe("image_not_allowlisted");
    expect(r.rejection.image).toBe("redis:7");
    expect(r.rejection.action).toEqual({
      type: "add_to_allowlist",
      image: "redis:7",
    });
    expect(r.rejection.error).toContain("redis:7");
  });

  it("rejects an unsafe key naming the key", () => {
    const r = prepareServicesForSave(
      doc("postgres:16", "    privileged: true\n"),
      [entry()],
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejection.code).toBe("invalid_services");
    expect(r.rejection.error).toContain("privileged");
    expect(r.rejection.errors?.[0]?.key).toBe("privileged");
  });

  it("an image naming a digest prefers that entry; otherwise the latest approval wins", () => {
    const older = entry({ digest: D1, approvedAt: new Date("2026-01-01") });
    const newer = entry({ digest: D2, approvedAt: new Date("2026-02-01") });
    expect(findApprovedEntry("postgres:16", [older, newer])?.digest).toBe(D2);
    expect(findApprovedEntry(`postgres@${D1}`, [older, newer])?.digest).toBe(
      D1,
    );
    expect(findApprovedEntry("mysql:8", [older, newer])).toBeUndefined();
  });
});

describe("SUGGESTED_SERVICES", () => {
  it("lists the common images on docker.io", () => {
    expect(SUGGESTED_SERVICES.map((s) => s.repository)).toEqual([
      "postgres",
      "redis",
      "mysql",
      "mongo",
      "rabbitmq",
    ]);
    expect(
      SUGGESTED_SERVICES.every((s) => s.registryHost === "docker.io"),
    ).toBe(true);
  });
});

describe("AllowedServiceAdder", () => {
  const view = (digest: string): AllowedServiceView => ({
    id: "e1",
    accountId: "acct",
    registryId: "reg1",
    repository: "postgres",
    tag: "16",
    digest,
    scanStatus: "not_scanned",
    approvedAt: new Date(),
    approvedBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  function build(opts: {
    registry?: { host: string; credentialEncrypted: string | null } | null;
    status?: number;
  }) {
    const added: unknown[] = [];
    const urls: Array<{ url: string; auth?: string }> = [];
    const adder = new AllowedServiceAdder({
      prisma: {
        accountRegistry: {
          findFirst: async () =>
            opts.registry === undefined
              ? { host: "docker.io", credentialEncrypted: null }
              : opts.registry,
        },
      } as never,
      allowlist: {
        add: async (_a: string, input: { digest: string }) => {
          added.push(input);
          return view(input.digest);
        },
      },
      crypto: { decrypt: (s: string) => s.replace("enc:", "") },
      fetch: async (url, init) => {
        urls.push({ url, auth: init?.headers?.Authorization });
        if (url.includes("/token"))
          return new Response(JSON.stringify({ token: "t" }));
        return new Response("{}", {
          status: opts.status ?? 200,
          headers: { "docker-content-digest": D1 },
        });
      },
    });
    return { adder, added, urls };
  }

  it("resolves and stores the digest", async () => {
    const { adder, added } = build({});
    const out = await adder.add("acct", {
      registryId: "reg1",
      repository: "postgres",
      tag: "16",
    });
    expect(out.digest).toBe(D1);
    expect(added[0]).toMatchObject({ digest: D1, tag: "16" });
  });

  it("resolve returns the digest and stores nothing", async () => {
    const { adder, added } = build({});
    const out = await adder.resolve("acct", {
      registryId: "reg1",
      repository: "postgres",
      tag: "16",
    });
    expect(out).toEqual({
      registryHost: "docker.io",
      repository: "postgres",
      tag: "16",
      digest: D1,
    });
    expect(added).toEqual([]);
  });

  it("add with a stale expectedDigest conflicts and stores nothing", async () => {
    const { adder, added } = build({});
    await expect(
      adder.add("acct", {
        registryId: "reg1",
        repository: "postgres",
        tag: "16",
        expectedDigest: D2,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(added).toEqual([]);
    const ok = await adder.add("acct", {
      registryId: "reg1",
      repository: "postgres",
      tag: "16",
      expectedDigest: D1,
    });
    expect(ok.digest).toBe(D1);
  });

  it("decrypts the registry credential for the token exchange", async () => {
    const { adder, urls } = build({
      registry: { host: "docker.io", credentialEncrypted: "enc:user:pw" },
    });
    await adder.add("acct", { registryId: "r", repository: "p", tag: "1" });
    expect(urls[0]?.auth).toBe(
      `Basic ${Buffer.from("user:pw").toString("base64")}`,
    );
  });

  it("maps a missing registry and a missing image to 404", async () => {
    await expect(
      build({ registry: null }).adder.add("a", {
        registryId: "x",
        repository: "p",
        tag: "1",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      build({ status: 404 }).adder.add("a", {
        registryId: "x",
        repository: "p",
        tag: "1",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("maps an unsupported registry to 422 and a registry failure to 502", async () => {
    await expect(
      build({
        registry: { host: "quay.example.test", credentialEncrypted: null },
      }).adder.add("a", { registryId: "x", repository: "p", tag: "1" }),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
    await expect(
      build({ status: 500 }).adder.add("a", {
        registryId: "x",
        repository: "p",
        tag: "1",
      }),
    ).rejects.toBeInstanceOf(BadGatewayError);
  });
});
