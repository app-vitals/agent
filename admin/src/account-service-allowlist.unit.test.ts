/**
 * Unit tests for the service allowlist: reference matching, malformed
 * services JSON, duplicate handling, removal guard, account scoping. Uses an
 * in-memory fake of the Prisma delegates the service touches.
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  AccountServiceAllowlist,
  imageMatchesAllowedService,
  SCAN_STATUSES,
  servicesUsingAllowedService,
  toServicesMap,
} from "./account-service-allowlist.ts";
import { ConflictError, NotFoundError } from "./errors.ts";

const ENTRY = {
  repository: "library/postgres",
  tag: "16",
  digest: "sha256:abc",
};
const HOST = "registry.example.test";

describe("imageMatchesAllowedService", () => {
  it.each([
    "library/postgres:16",
    "registry.example.test/library/postgres:16",
    "library/postgres:16@sha256:abc",
    "registry.example.test/library/postgres:16@sha256:abc",
    "library/postgres@sha256:abc",
    " library/postgres:16 ",
  ])("matches %s", (image) => {
    expect(imageMatchesAllowedService(image, ENTRY, HOST)).toBe(true);
  });

  it.each([
    "library/postgres:15",
    "library/postgres",
    "other.test/library/postgres:16",
    "postgres:16",
    "library/postgres:16@sha256:other",
    "",
    undefined,
    42,
    null,
  ])("does not match %p", (image) => {
    expect(imageMatchesAllowedService(image, ENTRY, HOST)).toBe(false);
  });
});

describe("servicesUsingAllowedService", () => {
  it("returns the names of matching services", () => {
    expect(
      servicesUsingAllowedService(
        {
          db: { image: "library/postgres:16" },
          cache: { image: "library/redis:7" },
          db2: { image: `${HOST}/library/postgres:16` },
        },
        ENTRY,
        HOST,
      ),
    ).toEqual(["db", "db2"]);
  });

  it.each([
    [null],
    [undefined],
    ["x"],
    [3],
    [[]],
    [[{ image: "library/postgres:16" }]],
  ])("tolerates malformed value %p", (value) => {
    expect(servicesUsingAllowedService(value, ENTRY, HOST)).toEqual([]);
  });

  it("skips malformed members", () => {
    expect(
      servicesUsingAllowedService(
        { a: null, b: "library/postgres:16", c: { image: 5 }, d: {} },
        ENTRY,
        HOST,
      ),
    ).toEqual([]);
  });
});

describe("toServicesMap", () => {
  it("returns objects and null otherwise", () => {
    expect(toServicesMap({ db: { image: "x" } })).toEqual({
      db: { image: "x" },
    });
    expect(toServicesMap(null)).toBeNull();
    expect(toServicesMap([])).toBeNull();
    expect(toServicesMap("x")).toBeNull();
  });
});

type Row = Record<string, unknown>;

function matches(r: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v !== null && typeof v === "object" && "not" in (v as Row))
      return r[k] !== (v as Row).not && r[k] !== undefined;
    return r[k] === v;
  });
}

function setup(opts: { uniqueRace?: boolean } = {}) {
  const registries: Row[] = [
    { id: "reg-1", accountId: "acct-1", host: HOST },
    { id: "reg-2", accountId: "acct-2", host: "other.test" },
  ];
  const entries: Row[] = [];
  const agents: Row[] = [];
  let n = 0;
  const prisma = {
    accountRegistry: {
      findFirst: async ({ where }: { where: Row }) =>
        registries.find((r) => matches(r, where)) ?? null,
    },
    accountAllowedService: {
      findFirst: async ({ where }: { where: Row; include?: unknown }) => {
        const row = entries.find((r) => matches(r, where));
        if (!row) return null;
        return {
          ...row,
          registry: registries.find((g) => g.id === row.registryId),
        };
      },
      findMany: async ({ where }: { where: Row }) =>
        entries.filter((r) => matches(r, where)),
      create: async ({ data }: { data: Row }) => {
        if (opts.uniqueRace)
          throw Object.assign(new Error("dup"), { code: "P2002" });
        const row = {
          id: `e-${++n}`,
          scanStatus: "not_scanned",
          approvedAt: new Date(0),
          createdAt: new Date(0),
          updatedAt: new Date(0),
          ...data,
        };
        entries.push(row);
        return row;
      },
      delete: async ({ where }: { where: Row }) => {
        entries.splice(
          entries.findIndex((r) => matches(r, where)),
          1,
        );
        return {};
      },
    },
    agent: {
      findMany: async ({ where }: { where: Row }) =>
        agents.filter((a) => a.accountId === where.accountId && a.services),
      findFirst: async ({ where }: { where: Row }) =>
        agents.find((a) => matches(a, where)) ?? null,
    },
  } as unknown as PrismaClient;
  return { entries, agents, svc: new AccountServiceAllowlist(prisma) };
}

const INPUT = { registryId: "reg-1", ...ENTRY };

describe("AccountServiceAllowlist", () => {
  it("shares the scan status set and defaults not_scanned", async () => {
    const { svc } = setup();
    expect(SCAN_STATUSES).toContain("not_scanned");
    const view = await svc.add("acct-1", { ...INPUT, approvedBy: "a@b.test" });
    expect(view.scanStatus).toBe("not_scanned");
    expect(view.approvedBy).toBe("a@b.test");
  });

  it("rejects a registry from another account", async () => {
    const { svc } = setup();
    await expect(
      svc.add("acct-1", { ...INPUT, registryId: "reg-2" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("rejects a duplicate repository+digest (pre-check)", async () => {
    const { svc } = setup();
    await svc.add("acct-1", INPUT);
    await expect(
      svc.add("acct-1", { ...INPUT, tag: "latest" }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("allows the same repository with a new digest", async () => {
    const { svc } = setup();
    await svc.add("acct-1", INPUT);
    await svc.add("acct-1", { ...INPUT, digest: "sha256:def" });
    expect(await svc.list("acct-1")).toHaveLength(2);
  });

  it("maps P2002 from a racing insert to ConflictError", async () => {
    const { svc } = setup({ uniqueRace: true });
    await expect(svc.add("acct-1", INPUT)).rejects.toBeInstanceOf(
      ConflictError,
    );
  });

  it("scopes list and remove by account", async () => {
    const { svc } = setup();
    const v = await svc.add("acct-1", INPUT);
    expect(await svc.list("acct-2")).toEqual([]);
    await expect(svc.remove("acct-2", v.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("refuses removal while an agent uses the entry, naming agents", async () => {
    const { svc, agents, entries } = setup();
    const v = await svc.add("acct-1", INPUT);
    agents.push(
      {
        id: "a1",
        accountId: "acct-1",
        name: "Alpha",
        services: { db: { image: "library/postgres:16" } },
      },
      {
        id: "a2",
        accountId: "acct-1",
        name: "Beta",
        services: { db: { image: "library/redis:7" } },
      },
      {
        id: "a3",
        accountId: "acct-2",
        name: "Gamma",
        services: { db: { image: "library/postgres:16" } },
      },
    );
    const err = await svc.remove("acct-1", v.id).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.message).toContain("Alpha");
    expect(err.message).not.toContain("Beta");
    expect(err.message).not.toContain("Gamma");
    expect(entries).toHaveLength(1);
    agents[0].services = null;
    await svc.remove("acct-1", v.id);
    expect(entries).toHaveLength(0);
  });

  it("reads an agent's services scoped to the account", async () => {
    const { svc, agents } = setup();
    agents.push(
      {
        id: "a1",
        accountId: "acct-1",
        name: "A",
        services: { db: { image: "x" } },
      },
      { id: "a2", accountId: "acct-1", name: "B", services: null },
    );
    expect(await svc.getAgentServices("acct-1", "a1")).toEqual({
      db: { image: "x" },
    });
    expect(await svc.getAgentServices("acct-1", "a2")).toBeNull();
    await expect(svc.getAgentServices("acct-2", "a1")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});
