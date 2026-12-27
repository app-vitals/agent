/**
 * admin/src/github-pat-env-copy.unit.test.ts
 * When an agent still needs the GitHub PAT's env copy.
 */

import { describe, expect, it } from "bun:test";
import {
  hasBrokeredGithubRoute,
  type PatEnvCopyFacts,
  patEnvCopyBlockers,
  RECORD_PAT_MIN_RUNTIME_VERSION,
} from "./github-pat-env-copy.ts";

const facts = (over: Partial<PatEnvCopyFacts> = {}): PatEnvCopyFacts => ({
  selfHosted: false,
  imageId: null,
  platformBaseVersion: null,
  routes: [{ kind: "gh", enabled: true }],
  ...over,
});

describe("hasBrokeredGithubRoute", () => {
  it("counts an enabled gh or git route", () => {
    expect(hasBrokeredGithubRoute([{ kind: "gh", enabled: true }])).toBe(true);
    expect(hasBrokeredGithubRoute([{ kind: "git", enabled: true }])).toBe(true);
  });

  it("ignores disabled routes and other kinds", () => {
    expect(hasBrokeredGithubRoute([])).toBe(false);
    expect(
      hasBrokeredGithubRoute([
        { kind: "gh", enabled: false },
        { kind: "http", enabled: true },
      ]),
    ).toBe(false);
  });
});

describe("patEnvCopyBlockers", () => {
  it("has none for a routed agent on the platform image", () => {
    expect(patEnvCopyBlockers(facts())).toEqual([]);
  });

  it("needs the env copy without a brokered gh or git route", () => {
    expect(patEnvCopyBlockers(facts({ routes: [] }))).toEqual([
      "no_brokered_github_route",
    ]);
  });

  it("cannot tell the runtime version of a self-hosted agent", () => {
    expect(patEnvCopyBlockers(facts({ selfHosted: true }))).toEqual([
      "runtime_version_unconfirmed",
    ]);
  });

  it("cannot tell the runtime version of an account image without one", () => {
    for (const platformBaseVersion of [null, "", "latest", "5.x"]) {
      expect(
        patEnvCopyBlockers(facts({ imageId: "img-1", platformBaseVersion })),
      ).toEqual(["runtime_version_unconfirmed"]);
    }
  });

  it("compares an account image's base version with the first release reading the record", () => {
    const blockers = (platformBaseVersion: string) =>
      patEnvCopyBlockers(facts({ imageId: "img-1", platformBaseVersion }));
    expect(RECORD_PAT_MIN_RUNTIME_VERSION).toBe("5.32.0");
    expect(blockers("5.31.9")).toEqual(["runtime_too_old"]);
    expect(blockers("v4.40.0")).toEqual(["runtime_too_old"]);
    expect(blockers("5.32.0")).toEqual([]);
    expect(blockers("v5.32.1")).toEqual([]);
    expect(blockers("15.12.0")).toEqual([]);
  });

  it("reports every blocker", () => {
    expect(patEnvCopyBlockers(facts({ selfHosted: true, routes: [] }))).toEqual(
      ["no_brokered_github_route", "runtime_version_unconfirmed"],
    );
  });
});
