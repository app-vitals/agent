import { describe, expect, it } from "bun:test";
import {
  type DiscoveredInstallation,
  discoverInstallations,
  mergeInstallationsByOwner,
  selectInstallations,
} from "./github-installations.ts";

const inst = (
  id: number,
  owner: string,
  suspendedAt: string | null = null,
): DiscoveredInstallation => ({ id, owner, suspendedAt });

describe("selectInstallations", () => {
  const discovered = [inst(30, "Acme"), inst(10, "beta"), inst(20, "stranger")];

  it("ignores installations whose owner is neither in scope nor pinned (case-insensitive)", () => {
    const r = selectInstallations({
      discovered,
      scopedRepos: ["acme/web", "BETA/api"],
      scopeSynced: true,
    });
    expect(r.installations.map((i) => i.id)).toEqual([10, 30]);
  });

  it("defaults to the lowest id when unpinned", () => {
    const r = selectInstallations({
      discovered,
      scopedRepos: ["acme/web", "beta/api"],
      scopeSynced: true,
    });
    expect(r.defaultId).toBe(10);
  });

  it("defaults to the pin and includes it even when out of scope", () => {
    const r = selectInstallations({
      discovered,
      scopedRepos: ["beta/api"],
      scopeSynced: true,
      pinnedId: 20,
    });
    expect(r.defaultId).toBe(20);
    expect(r.installations.map((i) => i.id)).toEqual([10, 20]);
  });

  it("pinned id wins over a discovered id for the same owner", () => {
    const r = selectInstallations({
      discovered: [inst(5, "acme"), inst(9, "Acme")],
      scopedRepos: ["acme/web"],
      scopeSynced: true,
      pinnedId: 9,
    });
    expect(r.installations).toHaveLength(1);
    expect(r.installations[0]).toMatchObject({ id: 9, pinned: true });
  });

  it("unsynced scope yields pinned-only, never empty", () => {
    const r = selectInstallations({
      discovered,
      scopedRepos: [],
      scopeSynced: false,
      pinnedId: 20,
    });
    expect(r.installations.map((i) => i.id)).toEqual([20]);
  });

  it("keeps a pinned id that discovery did not return", () => {
    const r = selectInstallations({
      discovered: [],
      scopedRepos: [],
      scopeSynced: false,
      pinnedId: 77,
    });
    expect(r.installations).toEqual([
      { id: 77, owner: null, suspended: false, pinned: true },
    ]);
    expect(r.defaultId).toBe(77);
  });

  it("flags suspended installations", () => {
    const r = selectInstallations({
      discovered: [inst(1, "acme", "2026-03-01T00:00:00Z")],
      scopedRepos: ["acme/web"],
      scopeSynced: true,
    });
    expect(r.installations[0].suspended).toBe(true);
  });
});

describe("discoverInstallations", () => {
  it("returns an error result instead of throwing when fetch rejects", async () => {
    const fetchFn = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const r = await discoverInstallations("jwt", fetchFn);
    expect(r).toEqual({ ok: false, error: "network down" });
  });
});

describe("mergeInstallationsByOwner", () => {
  const sel = (id: number, owner: string | null, pinned = false) => ({
    id,
    owner,
    suspended: false,
    pinned,
  });

  it("the lowest priority number wins an owner; the other app's installation is shadowed", () => {
    const r = mergeInstallationsByOwner([
      {
        appId: "200",
        priority: 2,
        pinnedId: null,
        installations: [sel(5, "acme")],
      },
      {
        appId: "100",
        priority: 1,
        pinnedId: null,
        installations: [sel(9, "Acme"), sel(12, "beta")],
      },
    ]);
    expect(r.installations).toEqual([
      { ...sel(5, "acme"), appId: "200", shadowed: true },
      { ...sel(9, "Acme"), appId: "100", shadowed: false },
      { ...sel(12, "beta"), appId: "100", shadowed: false },
    ]);
  });

  it("owners on only one app are never shadowed", () => {
    const r = mergeInstallationsByOwner([
      {
        appId: "100",
        priority: 1,
        pinnedId: null,
        installations: [sel(3, "acme")],
      },
      {
        appId: "200",
        priority: 2,
        pinnedId: null,
        installations: [sel(4, "beta"), sel(7, null, true)],
      },
    ]);
    expect(r.installations.map((i) => [i.id, i.shadowed])).toEqual([
      [3, false],
      [4, false],
      [7, false],
    ]);
  });

  it("equal priorities keep input order: the first app wins", () => {
    const r = mergeInstallationsByOwner([
      {
        appId: "100",
        priority: 1,
        pinnedId: null,
        installations: [sel(8, "acme")],
      },
      {
        appId: "200",
        priority: 1,
        pinnedId: null,
        installations: [sel(2, "acme")],
      },
    ]);
    expect(r.installations.find((i) => i.id === 8)?.shadowed).toBe(false);
    expect(r.installations.find((i) => i.id === 2)?.shadowed).toBe(true);
  });

  it("defaults to the lowest id of the highest-priority app, not the lowest id overall", () => {
    const r = mergeInstallationsByOwner([
      {
        appId: "200",
        priority: 5,
        pinnedId: null,
        installations: [sel(1, "beta")],
      },
      {
        appId: "100",
        priority: 1,
        pinnedId: null,
        installations: [sel(40, "acme"), sel(30, "gamma")],
      },
    ]);
    expect(r.defaultId).toBe(30);
  });

  it("defaults to the highest-priority app's pin when it has one", () => {
    const r = mergeInstallationsByOwner([
      {
        appId: "100",
        priority: 1,
        pinnedId: 40,
        installations: [sel(30, "gamma"), sel(40, "acme", true)],
      },
      {
        appId: "200",
        priority: 2,
        pinnedId: null,
        installations: [sel(1, "beta")],
      },
    ]);
    expect(r.defaultId).toBe(40);
  });

  it("falls through to the next app when the highest-priority app has no installations", () => {
    const r = mergeInstallationsByOwner([
      { appId: "100", priority: 1, pinnedId: null, installations: [] },
      {
        appId: "200",
        priority: 2,
        pinnedId: null,
        installations: [sel(6, "beta"), sel(4, "acme")],
      },
    ]);
    expect(r.defaultId).toBe(4);
  });

  it("one app matches selectInstallations: same ids, pin and default, nothing shadowed", () => {
    const selection = selectInstallations({
      discovered: [inst(30, "Acme"), inst(10, "beta")],
      scopedRepos: ["acme/web", "beta/api"],
      scopeSynced: true,
      pinnedId: 30,
    });
    const r = mergeInstallationsByOwner([
      {
        appId: null,
        priority: 0,
        pinnedId: 30,
        installations: selection.installations,
      },
    ]);
    expect(r.defaultId).toBe(selection.defaultId);
    expect(r.installations).toEqual(
      selection.installations.map((i) => ({
        ...i,
        appId: null,
        shadowed: false,
      })),
    );
  });

  it("no apps selects nothing", () => {
    expect(mergeInstallationsByOwner([])).toEqual({
      installations: [],
      defaultId: null,
    });
  });
});
