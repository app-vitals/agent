/**
 * Unit tests for the account registry and image services: account scoping,
 * credential never in a read shape, delete guards. Uses an in-memory fake of
 * the Prisma delegates the services touch.
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  AccountImageService,
  AccountRegistryService,
  SCAN_STATUSES,
} from "./account-images.ts";
import { ConflictError, NotFoundError } from "./errors.ts";
import type { TokenCrypto } from "./token-crypto.ts";

type Row = Record<string, unknown>;

function delegate(rows: Row[], extra?: (r: Row) => void) {
  let n = 0;
  const match = (r: Row, where: Row) =>
    Object.entries(where).every(([k, v]) => r[k] === v);
  return {
    rows,
    create: async ({ data }: { data: Row }) => {
      const row = {
        id: `id-${++n}`,
        scanStatus: "not_scanned",
        digest: null,
        resolvedAt: null,
        platformBaseVersion: null,
        repositoryPrefix: null,
        credentialEncrypted: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        ...data,
      };
      extra?.(row);
      rows.push(row);
      return row;
    },
    findMany: async ({ where }: { where: Row }) =>
      rows.filter((r) => match(r, where)),
    findFirst: async ({ where }: { where: Row }) =>
      rows.find((r) => match(r, where)) ?? null,
    count: async ({ where }: { where: Row }) =>
      rows.filter((r) => match(r, where)).length,
    delete: async ({ where }: { where: Row }) => {
      const i = rows.findIndex((r) => match(r, where));
      rows.splice(i, 1);
      return {};
    },
  };
}

function setup() {
  const registry = delegate([]);
  const image = delegate([]);
  const agent = delegate([]);
  const prisma = {
    accountRegistry: registry,
    accountImage: image,
    agent,
  } as unknown as PrismaClient;
  const crypto: TokenCrypto = {
    encrypt: (s) => `enc(${s})`,
    decrypt: (s) => s.slice(4, -1),
  };
  return {
    registry,
    image,
    agent,
    regs: new AccountRegistryService(prisma, crypto),
    imgs: new AccountImageService(prisma),
  };
}

describe("AccountRegistryService", () => {
  it("stores the credential encrypted and never returns it", async () => {
    const { regs, registry } = setup();
    const view = await regs.create("a1", {
      name: "main",
      host: "registry.example.test",
      credential: "pull-secret",
    });
    expect(registry.rows[0]?.credentialEncrypted).toBe("enc(pull-secret)");
    expect(view.hasCredential).toBe(true);
    for (const v of [
      view,
      await regs.get("a1", view.id),
      ...(await regs.list("a1")),
    ])
      expect(JSON.stringify(v)).not.toContain("pull-secret");
    expect("credentialEncrypted" in view).toBe(false);
    expect("credential" in view).toBe(false);
  });

  it("reports no credential when none given", async () => {
    const { regs } = setup();
    const view = await regs.create("a1", { name: "n", host: "h.example.test" });
    expect(view.hasCredential).toBe(false);
  });

  it("scopes by account", async () => {
    const { regs } = setup();
    const view = await regs.create("a1", { name: "n", host: "h.example.test" });
    expect(await regs.list("a2")).toEqual([]);
    await expect(regs.get("a2", view.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(regs.delete("a2", view.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("deletes an empty registry", async () => {
    const { regs, registry } = setup();
    const view = await regs.create("a1", { name: "n", host: "h.example.test" });
    await regs.delete("a1", view.id);
    expect(registry.rows).toHaveLength(0);
  });

  it("rejects deleting a registry that has images", async () => {
    const { regs, imgs, registry } = setup();
    const view = await regs.create("a1", { name: "n", host: "h.example.test" });
    await imgs.create("a1", {
      registryId: view.id,
      repository: "team/app",
      tag: "1.0",
    });
    await expect(regs.delete("a1", view.id)).rejects.toBeInstanceOf(
      ConflictError,
    );
    expect(registry.rows).toHaveLength(1);
  });
});

describe("AccountImageService", () => {
  it("creates an image defaulting to not_scanned", async () => {
    const { regs, imgs } = setup();
    const r = await regs.create("a1", { name: "n", host: "h.example.test" });
    const view = await imgs.create("a1", {
      registryId: r.id,
      repository: "team/app",
      tag: "1.0",
    });
    expect(view.scanStatus).toBe("not_scanned");
    expect(SCAN_STATUSES as readonly string[]).toContain(view.scanStatus);
    expect(view.digest).toBeNull();
  });

  it("refuses an image on another account's registry", async () => {
    const { regs, imgs } = setup();
    const r = await regs.create("a1", { name: "n", host: "h.example.test" });
    await expect(
      imgs.create("a2", { registryId: r.id, repository: "x", tag: "1" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("scopes list, get and delete by account", async () => {
    const { regs, imgs } = setup();
    const r = await regs.create("a1", { name: "n", host: "h.example.test" });
    const i = await imgs.create("a1", {
      registryId: r.id,
      repository: "x",
      tag: "1",
    });
    expect(await imgs.list("a2")).toEqual([]);
    expect(await imgs.list("a1")).toHaveLength(1);
    await expect(imgs.get("a2", i.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(imgs.delete("a2", i.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("rejects deleting an image assigned to an agent", async () => {
    const { regs, imgs, agent, image } = setup();
    const r = await regs.create("a1", { name: "n", host: "h.example.test" });
    const i = await imgs.create("a1", {
      registryId: r.id,
      repository: "x",
      tag: "1",
    });
    agent.rows.push({ id: "ag1", imageId: i.id });
    await expect(imgs.delete("a1", i.id)).rejects.toThrow(/assigned to/);
    expect(image.rows).toHaveLength(1);
    agent.rows.length = 0;
    await imgs.delete("a1", i.id);
    expect(image.rows).toHaveLength(0);
  });
});
