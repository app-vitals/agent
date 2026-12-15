import { describe, expect, it, spyOn } from "bun:test";
import type { AppTokenUpdate } from "./credential-broker-app-tokens.ts";
import type {
  InstallationState,
  InstallationsSnapshot,
} from "./github-installations.ts";
import { type GitHubAuthDeps, setupGitHubAuth } from "./setup-github-auth.ts";

function inst(
  id: number,
  owner: string,
  over: Partial<InstallationState> = {},
): InstallationState {
  return { id, owner, pinned: false, health: "ok", reason: null, ...over };
}

/** A fake manager whose `refresh` marks the ids in `rejectAtMint` broken. */
async function boot(
  installations: InstallationState[],
  rejectAtMint: number[] = [],
  pinnedId: number | null = null,
) {
  const written: AppTokenUpdate[] = [];
  const state: InstallationsSnapshot = {
    installations,
    defaultId: installations[0]?.id ?? null,
  };
  const deps = {
    env: {},
    getApps: () => [{ appId: "1", priority: 1, privateKey: "k", pinnedId }],
    createTokenManager: () => ({
      getToken: async () => {
        throw new Error("This installation has been suspended");
      },
      startBackgroundRefresh: () => {},
    }),
    getBotIdentity: async () => ({ slug: "bot", name: "bot", userId: 9 }),
    spawnSync: () => ({ status: 0 }),
    publishToken: () => {},
    installations: {
      createManager: () => ({
        reconcile: async () => {},
        refresh: async () => {
          for (const i of state.installations)
            if (rejectAtMint.includes(i.id)) {
              i.health = "broken";
              i.reason = "mint_rejected";
            }
        },
        getState: () => state,
        getToken: async (id: number) => `tok_${id}`,
        start: () => {},
      }),
      getScopeOwners: () => null,
      publishTokens: (input: AppTokenUpdate) => written.push(input),
    },
  } as unknown as GitHubAuthDeps;
  const log = spyOn(console, "log").mockImplementation(() => {});
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    const active = await setupGitHubAuth(deps);
    return { active, written };
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
}

describe("setupGitHubAuth with a suspended installation", () => {
  it("suspended at discovery: activates with the healthy installation", async () => {
    const { active, written } = await boot([
      inst(1, "acme", { health: "broken", reason: "suspended" }),
      inst(2, "vendor"),
    ]);
    expect(active).toBe(true);
    expect(written[0]?.defaultToken).toBe("tok_2");
    expect(written[0]?.ownerTokens).toEqual({ vendor: "tok_2" });
  });

  it("suspended at mint: activates with the healthy installation", async () => {
    const { active, written } = await boot(
      [inst(1, "acme"), inst(2, "vendor")],
      [1],
    );
    expect(active).toBe(true);
    expect(written[0]?.ownerTokens).toEqual({ vendor: "tok_2" });
  });

  it("every installation broken: not active, nothing published, no throw", async () => {
    const { active, written } = await boot([inst(1, "acme")], [1]);
    expect(active).toBe(false);
    expect(written).toHaveLength(0);
  });

  it("every installation broken with a failing pin: not active, no throw", async () => {
    const { active } = await boot([inst(1, "acme")], [1], 1);
    expect(active).toBe(false);
  });
});
