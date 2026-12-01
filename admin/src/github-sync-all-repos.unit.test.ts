/**
 * admin/src/github-sync-all-repos.unit.test.ts
 * GIS-1.2: an org whose agent installation is on All repositories is skipped
 * by Sync (never switched), with the uninstall-and-reinstall message.
 */

import { describe, expect, it } from "bun:test";
import {
  ALL_REPOS_INSTALLATION_REASON,
  NOT_INSTALLED_ORG_REASON,
  planGithubSync,
} from "./github-sync.ts";
import type { UserRepoAccessResult } from "./user-repo-access-resolver.ts";

type Sel = "all" | "selected" | null;

const access = (pushable: string[], all: string[]): UserRepoAccessResult => ({
  username: "octo",
  outcome: "ok",
  userVerified: true,
  orgs: [
    {
      org: "acme",
      status: "ok",
      unresolved: 0,
      repos: all.map((fullName) => ({
        fullName,
        canPush: pushable.includes(fullName),
        level: pushable.includes(fullName)
          ? ("write" as const)
          : ("read" as const),
      })),
    },
  ],
  unresolved: 0,
  complete: true,
  checkedAt: "2026-11-25T00:00:00.000Z",
});

const INSTALLED = ["acme/a", "acme/b"];
const plan = (
  selection: Sel | undefined,
  requested?: {
    appAdds: string[];
    appRemoves: string[];
    agentRemoves: string[];
  },
  selectionKey = "acme",
) =>
  planGithubSync({
    username: "octo",
    access: access(["acme/a", "acme/new"], [...INSTALLED, "acme/new"]),
    agentRepos: [],
    installationRepos: { acme: INSTALLED },
    ...(selection === undefined
      ? {}
      : { selections: { [selectionKey]: selection } }),
    ...(requested ? { requested } : {}),
  });

describe("planGithubSync on an All repositories installation", () => {
  it("skips the org with the reinstall message and plans nothing for it", () => {
    const p = plan("all");
    expect(ALL_REPOS_INSTALLATION_REASON).toBe(
      "Sync does not work when the app has access to all repositories; uninstall the app and install again with selected repositories.",
    );
    expect(p.skippedOrgs).toEqual([
      { org: "acme", reason: ALL_REPOS_INSTALLATION_REASON },
    ]);
    expect(p.appAdds).toEqual([]);
    expect(p.appRemoves).toEqual([]);
    expect(p.removedRepos).toEqual([]);
    expect(p.warnings[0]).toContain("uninstall the app and install again");
    expect("selectionSwitches" in p).toBe(false);
  });

  it("reports confirmed lists for the org as not applied", () => {
    const p = plan("all", {
      appAdds: ["acme/new"],
      appRemoves: ["acme/b"],
      agentRemoves: [],
    });
    expect(p.appAdds).toEqual([]);
    expect(p.appRemoves).toEqual([]);
    expect(p.notApplied.map((n) => n.repo)).toEqual(["acme/b", "acme/new"]);
    expect(p.skippedOrgs).toHaveLength(1);
  });

  it("matches the selection key case-insensitively", () => {
    expect(plan("all", undefined, "ACME").skippedOrgs).toHaveLength(1);
  });

  it("never treats selected, null or a missing selection as all", () => {
    for (const sel of ["selected", null, undefined] as const) {
      const p = plan(sel);
      expect(p.skippedOrgs).toEqual([]);
      expect(p.appAdds).toEqual(["acme/new"]);
      expect(p.appRemoves).toEqual(["acme/b"]);
    }
  });

  it("still reports an add for an org with no installation as not applied", () => {
    const p = planGithubSync({
      username: "octo",
      access: access(["acme/a", "acme/new"], [...INSTALLED, "acme/new"]),
      agentRepos: [],
      installationRepos: { other: ["other/x"] },
      requested: { appAdds: ["acme/new"], appRemoves: [], agentRemoves: [] },
    });
    expect(p.appAdds).toEqual([]);
    expect(p.notApplied).toContainEqual({
      repo: "acme/new",
      reason: NOT_INSTALLED_ORG_REASON,
    });
  });
});
