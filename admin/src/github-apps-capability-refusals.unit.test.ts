import { describe, expect, it } from "bun:test";
import {
  GITHUB_CAPABILITY_IDS,
  githubCapability,
  githubCapabilityRefusal,
  INSTALLER_REFUSAL_CAPABILITIES,
} from "./github-apps-capabilities.ts";
import {
  GITHUB_APPS_STATE_REASONS,
  type GithubAppsState,
} from "./github-apps-state.ts";

const REFUSING_PATHS = [
  GITHUB_CAPABILITY_IDS.sync,
  GITHUB_CAPABILITY_IDS.installationReposList,
  ...INSTALLER_REFUSAL_CAPABILITIES,
];

describe("API refusal capabilities", () => {
  it("every refusing path names a lookup+installer capability", () => {
    for (const id of REFUSING_PATHS) {
      expect(githubCapability(id).requirement).toBe("lookup+installer");
    }
  });

  it("refusal reasons match the state reason text, and both refuses nothing", () => {
    for (const id of REFUSING_PATHS) {
      expect(githubCapabilityRefusal(id, "both")).toBeNull();
      for (const state of ["lookup_only", "lookup_missing"] as const) {
        expect(githubCapabilityRefusal(id, state)).toEqual({
          state,
          reason: GITHUB_APPS_STATE_REASONS[state],
        });
      }
    }
  });

  it("lookup-only capabilities are not refused when only the installer is missing", () => {
    const state: GithubAppsState = "lookup_only";
    expect(
      githubCapabilityRefusal(GITHUB_CAPABILITY_IDS.repoCrawlCache, state),
    ).toBeNull();
  });
});
