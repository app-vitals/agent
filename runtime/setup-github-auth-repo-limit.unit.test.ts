import { describe, expect, it, spyOn } from "bun:test";
import type { AppTokenUpdate } from "./credential-broker-app-tokens.ts";
import type { InstallationsSnapshot } from "./github-installations.ts";
import { RepoLimitError } from "./github-token-repo-limits.ts";
import { type GitHubAuthDeps, setupGitHubAuth } from "./setup-github-auth.ts";

function inst(id: number, owner: string) {
  return {
    id,
    owner,
    pinned: false,
    health: "ok" as const,
    reason: null,
    shadowed: false,
  };
}

/** Console output captured by the last run(). */
let infoLogs: string[] = [];
let errorLogs: string[] = [];
let activated: boolean | null = null;

/** Drives one boot write, then one refresh write, with `mint` deciding each token. */
async function run(
  mint: (id: number) => Promise<string>,
  installations: InstallationsSnapshot["installations"] = [
    inst(1, "acme"),
    inst(2, "vendor"),
  ],
) {
  const written: AppTokenUpdate[] = [];
  let onChanged = () => {};
  const state: InstallationsSnapshot = {
    installations,
    defaultId: 1,
  };
  const deps = {
    env: {},
    getApps: () => [
      { appId: "1", priority: 1, privateKey: "k", pinnedId: null },
    ],
    getBotIdentity: async () => ({ slug: "bot", name: "bot", userId: 9 }),
    spawnSync: () => ({ status: 0 }),
    installations: {
      createManager: (cb: () => void) => {
        onChanged = cb;
        return {
          reconcile: async () => {},
          getState: () => state,
          getToken: mint,
          start: () => {},
        };
      },
      getScopeOwners: () => ["acme", "vendor"],
      publishTokens: (input: AppTokenUpdate) => written.push(input),
    },
  } as unknown as GitHubAuthDeps;
  infoLogs = [];
  errorLogs = [];
  const log = spyOn(console, "log").mockImplementation((...a) => {
    infoLogs.push(a.map(String).join(" "));
  });
  const err = spyOn(console, "error").mockImplementation((...a) => {
    errorLogs.push(a.map(String).join(" "));
  });
  activated = await setupGitHubAuth(deps);
  onChanged();
  await new Promise((r) => setTimeout(r, 10));
  log.mockRestore();
  err.mockRestore();
  return written;
}

describe("setupGitHubAuth with a repo limit", () => {
  it("omits a refused owner and does not mark it failed (no stale token kept)", async () => {
    const written = await run(async (id) => {
      if (id === 2) throw new RepoLimitError("vendor", "no_repos", "none");
      return `tok${id}`;
    });
    const last = written.at(-1);
    expect(last?.ownerTokens).toEqual({ acme: "tok1" });
    expect(last?.failedOwners ?? []).toEqual([]);
    // Expected state: info log, never an error.
    expect(errorLogs.filter((l) => l.includes("repo limit"))).toEqual([]);
    expect(infoLogs.some((l) => l.includes("repo limit refused"))).toBe(true);
    expect(activated).toBe(true);
  });

  it("boot publishes the other owners' tokens and activates when one owner has no repos", async () => {
    const written = await run(async (id) => {
      if (id === 1) throw new RepoLimitError("acme", "no_repos", "none");
      return `tok${id}`;
    });
    // The default installation (acme) is skipped: boot falls back to any
    // minted token rather than failing.
    expect(activated).toBe(true);
    expect(written[0]).toEqual({
      defaultToken: "tok2",
      ownerTokens: { vendor: "tok2" },
    });
    expect(errorLogs).toEqual([]);
  });

  it("refresh never substitutes another owner's token for a refused default", async () => {
    let calls = 0;
    const written = await run(async (id) => {
      if (id === 1 && ++calls > 1) {
        throw new RepoLimitError("acme", "too_many_repos", "501 repos");
      }
      return `tok${id}`;
    });
    expect(written.at(-1)).toEqual({
      defaultToken: undefined,
      ownerTokens: { vendor: "tok2" },
      failedOwners: [],
      clearDefault: true,
    });
    expect(errorLogs.filter((l) => l.includes("repo limit"))).toEqual([]);
  });

  it("returns false quietly at boot when every owner is skipped, so the next tick retries", async () => {
    const written = await run(async () => {
      throw new RepoLimitError("acme", "no_repos", "none");
    });
    expect(activated).toBe(false);
    expect(written).toEqual([]);
    expect(errorLogs).toEqual([]);
  });

  it("publishes an empty update that clears the default when every owner is refused", async () => {
    let calls = 0;
    const written = await run(async (id) => {
      if (++calls > 2) throw new RepoLimitError("x", "no_repos", "none");
      return `tok${id}`;
    });
    expect(written).toHaveLength(2);
    expect(errorLogs.filter((l) => l.includes("repo limit"))).toEqual([]);
    expect(written.at(-1)).toEqual({
      defaultToken: undefined,
      ownerTokens: {},
      failedOwners: [],
      clearDefault: true,
    });
  });

  it("still treats an ordinary mint failure as transient", async () => {
    let calls = 0;
    const written = await run(async (id) => {
      if (id === 2 && ++calls > 1) throw new Error("socket hang up");
      return `tok${id}`;
    });
    expect(written.at(-1)?.failedOwners).toEqual(["vendor"]);
  });

  it("keeps a broken installation's owner as failed, and drops a shadowed one", async () => {
    const written = await run(
      async (id) => `tok${id}`,
      [
        inst(1, "acme"),
        { ...inst(2, "vendor"), health: "broken" as never },
        { ...inst(3, "other"), shadowed: true },
      ],
    );
    const last = written.at(-1);
    expect(last?.ownerTokens).toEqual({ acme: "tok1" });
    expect(last?.failedOwners).toEqual(["vendor"]);
  });
});
