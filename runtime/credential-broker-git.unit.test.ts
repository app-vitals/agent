import { describe, expect, it } from "bun:test";
import {
  applyGitBrokerRewrite,
  gitAnonymousFetchAllowed,
  gitInsteadOfKey,
  gitRequestAllowed,
  parseGitRequest,
} from "./credential-broker-git.ts";

describe("parseGitRequest", () => {
  it("accepts the three smart-HTTP endpoints, with or without .git", () => {
    expect(
      parseGitRequest(
        "GET",
        "/acme/app.git/info/refs",
        "?service=git-upload-pack",
      ),
    ).toEqual({ owner: "acme", repo: "app" });
    expect(
      parseGitRequest(
        "GET",
        "/acme/app/info/refs",
        "?service=git-receive-pack",
      ),
    ).toEqual({ owner: "acme", repo: "app" });
    expect(
      parseGitRequest("POST", "/acme/app.git/git-upload-pack", ""),
    ).toEqual({
      owner: "acme",
      repo: "app",
    });
    expect(parseGitRequest("POST", "/acme/a.b/git-receive-pack", "")).toEqual({
      owner: "acme",
      repo: "a.b",
    });
  });

  it("refuses everything else", () => {
    const refused: Array<[string, string, string]> = [
      ["GET", "/acme/app.git/info/refs", ""],
      ["GET", "/acme/app.git/info/refs", "?service=other"],
      ["POST", "/acme/app.git/info/refs", "?service=git-upload-pack"],
      ["GET", "/acme/app.git/git-upload-pack", ""],
      ["PUT", "/acme/app.git/git-receive-pack", ""],
      ["GET", "/acme/app.git/HEAD", ""],
      ["GET", "/acme/app.git/objects/info/packs", ""],
      ["GET", "/acme/app", ""],
      ["POST", "/acme/git-upload-pack", ""],
      ["POST", "/acme/app/extra/git-upload-pack", ""],
      ["POST", "/a/b/c/info/refs", ""],
      ["POST", "//app.git/git-upload-pack", ""],
      ["POST", "/acme/.git/git-upload-pack", ""],
    ];
    for (const [m, p, s] of refused) {
      expect(parseGitRequest(m, p, s)).toBeNull();
    }
  });
});

describe("gitRequestAllowed (repo scope)", () => {
  const policy = (paths: string[]) => ({ methods: ["*"], paths });
  const up = "?service=git-upload-pack";

  it("allows a repo in scope, case-insensitively, with or without .git", () => {
    const p = policy(["/acme/app"]);
    expect(gitRequestAllowed(p, "GET", "/acme/app.git/info/refs", up)).toBe(
      true,
    );
    expect(gitRequestAllowed(p, "POST", "/ACME/App/git-receive-pack", "")).toBe(
      true,
    );
  });

  it("supports owner wildcards", () => {
    expect(
      gitRequestAllowed(
        policy(["/acme/**"]),
        "POST",
        "/acme/x.git/git-upload-pack",
        "",
      ),
    ).toBe(true);
    expect(
      gitRequestAllowed(
        policy(["/acme/*"]),
        "POST",
        "/acme/x/git-upload-pack",
        "",
      ),
    ).toBe(true);
  });

  it("refuses a repo outside scope, empty scope and disallowed methods", () => {
    expect(
      gitRequestAllowed(
        policy(["/acme/app"]),
        "POST",
        "/acme/other/git-upload-pack",
        "",
      ),
    ).toBe(false);
    expect(
      gitRequestAllowed(
        policy(["/acme/app"]),
        "POST",
        "/evil/app/git-upload-pack",
        "",
      ),
    ).toBe(false);
    expect(
      gitRequestAllowed(
        policy(["/acme/app"]),
        "GET",
        "/acme/app2/info/refs",
        up,
      ),
    ).toBe(false);
    expect(
      gitRequestAllowed(policy([]), "POST", "/acme/app/git-upload-pack", ""),
    ).toBe(false);
    expect(
      gitRequestAllowed(
        { methods: ["GET"], paths: ["/acme/**"] },
        "POST",
        "/acme/app/git-upload-pack",
        "",
      ),
    ).toBe(false);
  });
});

describe("applyGitBrokerRewrite", () => {
  function run(
    routeName: string | null,
    port: number | null,
    state: { applied: string | null; swept?: boolean },
  ) {
    const calls: string[][] = [];
    state.swept = true;
    applyGitBrokerRewrite({
      routeName,
      port,
      state,
      spawnSync: (cmd, args) => {
        calls.push([cmd, ...args]);
        return { status: 0 };
      },
    });
    return calls;
  }

  it("asserts the insteadOf rewrite on each call when routed", () => {
    const state = { applied: null as string | null };
    const expected = [
      "git",
      "config",
      "--global",
      "--replace-all",
      "url.http://127.0.0.1:3462/git/.insteadOf",
      "https://github.com/",
    ];
    expect(run("git", 3462, state)).toEqual([expected]);
    expect(run("git", 3462, state)).toEqual([expected]);
    expect(gitInsteadOfKey(3462, "git")).toBe(
      "url.http://127.0.0.1:3462/git/.insteadOf",
    );
  });

  it("sweeps rewrites a previous process left, once, keeping the current key", () => {
    const calls: string[][] = [];
    const state: { applied: string | null; swept?: boolean } = {
      applied: null,
    };
    const spawnSync = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return {
        status: 0,
        stdout: args.includes("--get-regexp")
          ? "url.http://127.0.0.1:3400/git/.insteadof\nurl.http://127.0.0.1:3462/git/.insteadof\nurl.https://other/.insteadof\n"
          : "",
      };
    };
    applyGitBrokerRewrite({ routeName: null, port: null, state, spawnSync });
    expect(calls.filter((c) => c.includes("--unset-all"))).toEqual([
      [
        "git",
        "config",
        "--global",
        "--unset-all",
        "url.http://127.0.0.1:3400/git/.insteadof",
      ],
      [
        "git",
        "config",
        "--global",
        "--unset-all",
        "url.http://127.0.0.1:3462/git/.insteadof",
      ],
    ]);
    const before = calls.length;
    applyGitBrokerRewrite({ routeName: null, port: null, state, spawnSync });
    expect(calls.length).toBe(before);
  });

  it("does nothing for an unrouted agent", () => {
    expect(run(null, null, { applied: null })).toEqual([]);
    expect(run("git", null, { applied: null })).toEqual([]);
  });

  it("removes a rewrite it set once the git route is gone", () => {
    const state = { applied: null as string | null };
    run("git", 3462, state);
    expect(run(null, 3462, state)).toEqual([
      [
        "git",
        "config",
        "--global",
        "--unset-all",
        "url.http://127.0.0.1:3462/git/.insteadOf",
      ],
    ]);
    expect(run(null, 3462, state)).toEqual([]);
  });
});

describe("gitRequestAllowed (fetch-only repos)", () => {
  const policy = {
    methods: ["GET", "POST"],
    paths: ["/acme/app"],
    rules: [
      { method: "GET", path: "/globex/lib/git-upload-pack" },
      { method: "POST", path: "/globex/lib/git-upload-pack" },
    ],
  };
  const up = "?service=git-upload-pack";
  const rp = "?service=git-receive-pack";

  it("allows upload-pack on a fetch-only repo", () => {
    expect(
      gitRequestAllowed(policy, "GET", "/globex/lib.git/info/refs", up),
    ).toBe(true);
    expect(
      gitRequestAllowed(policy, "POST", "/Globex/Lib/git-upload-pack", ""),
    ).toBe(true);
  });

  it("denies receive-pack on a fetch-only repo", () => {
    expect(gitRequestAllowed(policy, "GET", "/globex/lib/info/refs", rp)).toBe(
      false,
    );
    expect(
      gitRequestAllowed(policy, "POST", "/globex/lib/git-receive-pack", ""),
    ).toBe(false);
  });

  it("keeps full access on a repo in the paths and denies unlisted repos", () => {
    expect(
      gitRequestAllowed(policy, "POST", "/acme/app/git-receive-pack", ""),
    ).toBe(true);
    expect(
      gitRequestAllowed(policy, "POST", "/globex/other/git-upload-pack", ""),
    ).toBe(false);
  });
});

describe("gitAnonymousFetchAllowed (publicFetch)", () => {
  const up = "?service=git-upload-pack";
  const rp = "?service=git-receive-pack";
  const on = { methods: ["*"], paths: ["/acme/app"], publicFetch: true };

  it("matches fetch requests only, when the flag is true", () => {
    expect(gitAnonymousFetchAllowed(on, "GET", "/x/y.git/info/refs", up)).toBe(
      true,
    );
    expect(
      gitAnonymousFetchAllowed(on, "POST", "/x/y.git/git-upload-pack", ""),
    ).toBe(true);
    expect(gitAnonymousFetchAllowed(on, "GET", "/x/y.git/info/refs", rp)).toBe(
      false,
    );
    expect(
      gitAnonymousFetchAllowed(on, "POST", "/x/y.git/git-receive-pack", ""),
    ).toBe(false);
    expect(gitAnonymousFetchAllowed(on, "GET", "/x/y.git/HEAD", "")).toBe(
      false,
    );
  });

  it("is off when the flag is absent or false", () => {
    const base = { methods: ["*"], paths: ["/acme/app"] };
    for (const p of [base, { ...base, publicFetch: false }]) {
      expect(gitAnonymousFetchAllowed(p, "GET", "/x/y/info/refs", up)).toBe(
        false,
      );
    }
  });

  it("does not widen gitRequestAllowed", () => {
    expect(gitRequestAllowed(on, "GET", "/x/y.git/info/refs", up)).toBe(false);
  });
});
