import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGhEnv,
  confineGhCwd,
  GH_GIT_CONFIG_OVERRIDES,
  GH_NO_CONFIG_DIR,
  GH_NO_GIT_DIR,
  GH_RUN_CWD,
  type GhCommandDecision,
  ghCommandAllowed,
  ghHostFromUpstream,
  ghRepoInScope,
  parseGhExecBody,
  pathWithoutWrapper,
  resolveGhBinary,
  splitGhJqFilter,
} from "./credential-broker-gh.ts";
import {
  encodeGhExitFrame,
  encodeGhFrame,
  GH_FRAME_STDERR,
  GH_FRAME_STDOUT,
  GhFrameDecoder,
} from "./credential-broker-gh-frames.ts";

const POLICY = { methods: ["*"], paths: ["/acme/app", "/Widgets/**"] };
const READ_ONLY = { methods: ["GET"], paths: ["/acme/app"] };

function allowed(argv: string[], policy = POLICY) {
  const d = ghCommandAllowed(policy, argv);
  expect(d.allowed).toBe(true);
  return (d as Extract<GhCommandDecision, { allowed: true }>).plan;
}

function denied(argv: string[], policy = POLICY) {
  const d = ghCommandAllowed(policy, argv);
  expect(d.allowed).toBe(false);
  return d as Extract<GhCommandDecision, { allowed: false }>;
}

describe("ghCommandAllowed: command forms", () => {
  it("allows the pr, issue, run and repo view forms", () => {
    expect(
      allowed(["pr", "create", "-R", "acme/app", "--title", "t", "-b", "x"])
        .form,
    ).toBe("pr create");
    expect(
      allowed(["pr", "view", "12", "-R", "acme/app", "--json", "state"]).form,
    ).toBe("pr view");
    expect(
      allowed(["pr", "checks", "12", "--repo=acme/app", "--watch"]).form,
    ).toBe("pr checks");
    expect(
      allowed(["pr", "merge", "12", "-Racme/app", "--squash", "--auto"]).form,
    ).toBe("pr merge");
    expect(
      allowed([
        "issue",
        "comment",
        "3",
        "-R",
        "acme/app",
        "-b",
        "see https://x.test/y",
      ]).form,
    ).toBe("issue comment");
    expect(
      allowed(["run", "view", "99", "-R", "acme/app", "--log-failed"]).form,
    ).toBe("run view");
    expect(allowed(["repo", "view", "acme/app", "--json", "name"]).form).toBe(
      "repo view",
    );
  });

  it("maps aliases to their form", () => {
    expect(allowed(["pr", "ls", "-R", "acme/app"]).form).toBe("pr list");
    expect(allowed(["issue", "new", "-R", "acme/app", "-t", "x"]).form).toBe(
      "issue create",
    );
  });

  it("denies auth, secrets, keys, destructive repo and other forms", () => {
    for (const argv of [
      ["auth", "token"],
      ["auth", "status"],
      ["secret", "list"],
      ["ssh-key", "list"],
      ["gpg-key", "add"],
      ["repo", "delete", "acme/app", "--yes"],
      ["repo", "archive", "acme/app"],
      ["repo", "edit", "acme/app"],
      ["repo", "deploy-key", "add"],
      ["workflow", "run", "ci.yml"],
      ["release", "delete", "v1"],
      ["config", "set", "x", "y"],
      ["extension", "install", "x/y"],
      ["alias", "set", "a", "b"],
      ["codespace", "list"],
      ["pr", "checkout", "1"],
      ["issue", "delete", "1"],
      ["run", "delete", "1"],
      ["variable", "set", "A"],
    ]) {
      expect(denied(argv).allowed).toBe(false);
    }
  });

  it("fails closed on empty, flag-first and oddly shaped argv", () => {
    denied([]);
    denied(["--version"]);
    denied(["-R", "acme/app", "pr", "view"]);
    denied(["pr"]);
    denied(["pr", "-R", "acme/app", "view"]);
    denied(["PR", "view"]);
    denied(["pr", "view\u0000"]);
    denied(["pr", "view", "-R", "evil/other"]);
  });

  it("denies unknown flags and flags that need a terminal", () => {
    denied(["pr", "create", "-R", "acme/app", "--web"]);
    denied(["pr", "create", "-R", "acme/app", "--editor"]);
    denied(["pr", "view", "-R", "acme/app", "--hostname", "x"]);
    denied(["pr", "view", "-R", "acme/app", "-Z"]);
    denied(["pr", "view", "-R", "acme/app", "--json"]);
  });

  it("denies URL arguments but allows URLs inside flag values", () => {
    expect(
      denied(["pr", "view", "https://github.com/evil/other/pull/1"]).reason,
    ).toContain("URL");
    allowed([
      "pr",
      "create",
      "-R",
      "acme/app",
      "-b",
      "https://x.test/a",
      "-t",
      "t",
    ]);
  });

  it("treats everything after -- as positional", () => {
    denied([
      "pr",
      "view",
      "-R",
      "acme/app",
      "--",
      "https://github.com/a/b/pull/1",
    ]);
    allowed(["pr", "view", "-R", "acme/app", "--", "feature"]);
  });
});

describe("ghCommandAllowed: broker-host files and expressions", () => {
  it("denies --body-file and -F on every body form", () => {
    for (const argv of [
      ["issue", "comment", "1", "-R", "acme/app", "-F", "/proc/1/environ"],
      ["issue", "comment", "1", "-R", "acme/app", "--body-file", "/x"],
      ["issue", "comment", "1", "-R", "acme/app", "--body-file=/x"],
      ["pr", "create", "-R", "acme/app", "-t", "t", "-F", "/x"],
      ["pr", "comment", "1", "-R", "acme/app", "-F/x"],
      ["pr", "review", "1", "-R", "acme/app", "-c", "-F", "/x"],
      ["pr", "merge", "1", "-R", "acme/app", "--body-file", "/x"],
      ["pr", "edit", "1", "-R", "acme/app", "-F", "/x"],
      ["issue", "create", "-R", "acme/app", "-t", "t", "-F", "/x"],
      ["issue", "edit", "1", "-R", "acme/app", "-F", "/x"],
    ]) {
      expect(denied(argv).reason).toContain("--body-file");
    }
    allowed(["issue", "comment", "1", "-R", "acme/app", "-b", "@/x"]);
  });

  it("denies api --input and -F fields that read a file", () => {
    for (const argv of [
      ["api", "repos/acme/app/issues", "--input", "body.json"],
      ["api", "-X", "POST", "repos/acme/app/issues", "--input=-"],
      ["api", "-X", "GET", "repos/acme/app", "--input", "body.json"],
    ]) {
      expect(denied(argv).reason).toContain("--input");
    }
    for (const argv of [
      [
        "api",
        "repos/acme/app/issues/3/comments",
        "-F",
        "body=@/proc/1/environ",
      ],
      ["api", "repos/acme/app/issues/3/comments", "-Fbody=@x"],
      ["api", "repos/acme/app/issues/3/comments", "--field", "body=@-"],
      ["api", "repos/acme/app/issues/3/comments", "--field=a[]=@x"],
      ["api", "repos/acme/app/issues/3/comments", "-F", "@x"],
    ]) {
      expect(denied(argv).reason).toContain("=@");
    }
    allowed(["api", "repos/acme/app/issues/3/comments", "-F", "body=a@b"]);
    allowed(["api", "repos/acme/app/issues/3/comments", "-f", "body=@x"]);
  });

  it("denies --jq and the output --template on forms and api", () => {
    for (const argv of [
      ["api", "repos/acme/app", "-q", "env.GH_TOKEN | explode"],
      ["api", "repos/acme/app", "--jq", "$ENV.GH_TOKEN"],
      ["api", "repos/acme/app", "--jq=.x"],
      ["api", "repos/acme/app", "-iq", ".x"],
      ["pr", "view", "1", "-R", "acme/app", "--json", "title", "-q", ".title"],
      ["run", "list", "-R", "acme/app", "--json", "status", "--jq", ".[]"],
    ]) {
      expect(denied(argv).reason).toContain("--jq");
    }
    for (const argv of [
      ["api", "repos/acme/app", "-t", "{{.name}}"],
      ["api", "repos/acme/app", "--template={{.name}}"],
      [
        "pr",
        "view",
        "1",
        "-R",
        "acme/app",
        "--json",
        "title",
        "-t",
        "{{.title}}",
      ],
      ["repo", "view", "acme/app", "--json", "name", "--template", "x"],
    ]) {
      expect(denied(argv).reason).toContain("--template");
    }
    // pr/issue create's -T names an issue template, not a Go template.
    allowed(["pr", "create", "-R", "acme/app", "-T", "bug.md", "-t", "x"]);
    allowed([
      "issue",
      "create",
      "-R",
      "acme/app",
      "--template",
      "Bug",
      "-t",
      "x",
    ]);
  });

  it("denies --search qualifiers that widen the repo scope", () => {
    for (const q of [
      "repo:evil/other",
      "is:open repo:evil/other",
      "REPO:evil/other",
      "Org:evil",
      "user:someone",
      "owner:someone",
      "-repo:acme/app",
      '"repo:evil/other"',
      "(repo:evil/x)",
      "fix repo :evil/x",
    ]) {
      for (const form of ["pr", "issue"]) {
        expect(
          denied([form, "list", "-R", "acme/app", "-S", q]).reason,
        ).toContain("--search");
        denied([form, "list", "-R", "acme/app", `--search=${q}`]);
      }
    }
    allowed(["pr", "list", "-R", "acme/app", "-S", "is:open review:required"]);
    allowed(["issue", "list", "-R", "acme/app", "--search", "myrepo: bug"]);
    allowed(["issue", "list", "-R", "acme/app", "--search", "author:bot"]);
  });
});

describe("splitGhJqFilter", () => {
  it("takes every spelling of -q/--jq off argv and keeps the last", () => {
    expect(splitGhJqFilter(["api", "repos/a/b", "-q", ".x"])).toEqual({
      argv: ["api", "repos/a/b"],
      jq: ".x",
    });
    expect(
      splitGhJqFilter(["api", "--jq=.a", "repos/a/b", "-q.b", "--paginate"]),
    ).toEqual({ argv: ["api", "repos/a/b", "--paginate"], jq: ".b" });
    expect(
      splitGhJqFilter([
        "pr",
        "view",
        "1",
        "-R",
        "a/b",
        "--json",
        "title",
        "--jq",
        ".title",
      ]),
    ).toEqual({
      argv: ["pr", "view", "1", "-R", "a/b", "--json", "title"],
      jq: ".title",
    });
    expect(splitGhJqFilter(["pr", "ls", "--json", "n", "-q", ".[]"])).toEqual({
      argv: ["pr", "ls", "--json", "n"],
      jq: ".[]",
    });
  });

  it("never mistakes a flag value or positional for -q", () => {
    const keep = [
      ["pr", "create", "-R", "a/b", "-b", "-q", "-t", "x"],
      ["api", "repos/a/b", "-f", "q=-q"],
      ["pr", "view", "-R", "a/b", "--", "-q"],
      ["api", "repos/a/b", "-iq", ".x"],
      ["auth", "token", "-q", ".x"],
      ["pr", "view", "--nope", "-q", ".x"],
      [],
    ];
    for (const argv of keep) {
      expect(splitGhJqFilter(argv)).toEqual({ argv, jq: null });
    }
  });
});

describe("confineGhCwd", () => {
  it("allows the workspace and below, resolving symlinks, and nothing else", () => {
    const root = mkdtempSync(join(tmpdir(), "gh-confine-"));
    const ws = join(root, "ws");
    const inner = join(ws, "repos", "app");
    const outside = join(root, "outside");
    const sibling = join(root, "ws-evil");
    for (const d of [inner, outside, sibling])
      mkdirSync(d, { recursive: true });
    symlinkSync(outside, join(ws, "escape"));
    symlinkSync(ws, join(root, "ws-link"));
    expect(confineGhCwd(ws, ws)).toBe(ws);
    expect(confineGhCwd(inner, ws)).toBe(inner);
    expect(confineGhCwd(join(inner, ".."), ws)).toBe(join(ws, "repos"));
    expect(confineGhCwd(join(root, "ws-link", "repos"), ws)).toBe(
      join(ws, "repos"),
    );
    expect(confineGhCwd(inner, join(root, "ws-link"))).toBe(inner);
    expect(confineGhCwd(outside, ws)).toBeNull();
    expect(confineGhCwd(sibling, ws)).toBeNull();
    expect(confineGhCwd(join(ws, "escape"), ws)).toBeNull();
    expect(confineGhCwd(join(ws, ".."), ws)).toBeNull();
    expect(confineGhCwd("/", ws)).toBeNull();
    expect(confineGhCwd(join(ws, "missing"), ws)).toBeNull();
    expect(confineGhCwd(inner, undefined)).toBeNull();
    expect(confineGhCwd(inner, "")).toBeNull();
  });
});

describe("ghCommandAllowed: repo scope", () => {
  it("matches -R in every spelling, case-insensitively", () => {
    for (const f of [
      ["-R", "ACME/App"],
      ["--repo", "acme/app"],
      ["--repo=acme/app"],
      ["-Racme/app"],
      ["-R=acme/app"],
    ]) {
      const t = allowed(["pr", "view", ...f]).target;
      expect(t.kind).toBe("repo");
      if (t.kind === "repo") {
        expect(`${t.owner}/${t.repo}`.toLowerCase()).toBe("acme/app");
      }
    }
  });

  it("denies repos outside the scope and malformed -R values", () => {
    for (const r of [
      "acme/other",
      "other/app",
      "acme",
      "h/acme/app",
      "acme/app/x",
      "../app",
    ]) {
      denied(["pr", "view", "-R", r]);
    }
    denied(["pr", "view", "-R", "acme/app", "-R", "acme/other"]);
    allowed(["pr", "view", "-R", "acme/app", "-R", "ACME/APP"]);
  });

  it("supports owner wildcards", () => {
    allowed(["issue", "list", "-R", "widgets/anything"]);
    allowed(["repo", "view", "WIDGETS/deep"]);
  });

  it("denies every form that would infer the repo from a git checkout", () => {
    for (const argv of [
      ["pr", "view", "5"],
      ["pr", "view"],
      ["pr", "status"],
      ["pr", "checks"],
      ["pr", "create", "--title", "t", "-b", "x"],
      ["pr", "merge", "5", "-d", "--squash"],
      ["pr", "close", "5", "-d"],
      ["issue", "list"],
      ["run", "watch", "9"],
    ]) {
      expect(denied(argv).reason).toContain("needs -R <owner>/<repo>");
    }
    expect(denied(["repo", "view"]).reason).toContain(
      "needs the repository as <owner>/<repo>",
    );
    expect(allowed(["pr", "view", "5", "-R", "acme/app"]).target).toEqual({
      kind: "repo",
      owner: "acme",
      repo: "app",
    });
  });

  it("ghRepoInScope", () => {
    expect(ghRepoInScope(POLICY, "ACME", "APP")).toBe(true);
    expect(ghRepoInScope(POLICY, "acme", "app2")).toBe(false);
    expect(ghRepoInScope({ methods: ["*"], paths: [] }, "acme", "app")).toBe(
      false,
    );
  });
});

describe("ghCommandAllowed: methods", () => {
  it("a GET-only route allows reads and denies mutating forms", () => {
    allowed(["pr", "view", "-R", "acme/app"], READ_ONLY);
    allowed(["api", "repos/acme/app/pulls"], READ_ONLY);
    denied(["pr", "merge", "1", "-R", "acme/app"], READ_ONLY);
    denied(["issue", "comment", "1", "-R", "acme/app", "-b", "x"], READ_ONLY);
    denied(["api", "-X", "POST", "repos/acme/app/issues"], READ_ONLY);
  });

  it("a route with no methods allows nothing", () => {
    denied(["pr", "view", "-R", "acme/app"], {
      methods: [],
      paths: ["/acme/app"],
    });
  });

  it("an empty path list allows nothing", () => {
    denied(["pr", "view", "-R", "acme/app"], { methods: ["*"], paths: [] });
  });
});

describe("ghCommandAllowed: api", () => {
  it("allows GET reads", () => {
    expect(allowed(["api", "repos/acme/app/pulls/1"]).form).toBe("api");
    allowed(["api", "/repos/acme/app/commits?per_page=5", "--paginate"]);
    allowed(["api", "-X", "GET", "repos/acme/app/issues", "-f", "state=open"]);
    allowed([
      "api",
      "-XGET",
      "repos/acme/app/issues",
      "-H",
      "Accept: application/vnd.github+json",
    ]);
    allowed(["api", "--method=GET", "repos/acme/app/issues"]);
    allowed(["api", "rate_limit"]);
  });

  it("allows only the write allowlist", () => {
    allowed(["api", "repos/acme/app/issues/3/comments", "-f", "body=hi"]);
    allowed([
      "api",
      "-X",
      "POST",
      "repos/acme/app/pulls/3/reviews",
      "-f",
      "event=APPROVE",
    ]);
    allowed([
      "api",
      "--method=PATCH",
      "repos/acme/app/issues/3",
      "-f",
      "state=closed",
    ]);
    allowed([
      "api",
      "repos/acme/app/statuses/0123456789abcdef",
      "-f",
      "state=success",
    ]);
    for (const argv of [
      ["api", "-X", "DELETE", "repos/acme/app"],
      ["api", "-X", "DELETE", "repos/acme/app/issues/3/comments"],
      ["api", "-XPUT", "repos/acme/app/pulls/3/merge"],
      ["api", "-X", "POST", "repos/acme/app/hooks", "-f", "name=web"],
      ["api", "-X", "POST", "repos/acme/app/keys", "-f", "key=x"],
      ["api", "-X", "POST", "repos/acme/app/actions/secrets/x"],
      ["api", "-X", "PUT", "repos/acme/app/collaborators/x"],
      ["api", "repos/acme/app/hooks", "-f", "name=web"],
      ["api", "repos/acme/app", "--input", "body.json"],
      ["api", "-X", "GET", "repos/acme/app", "--input", "body.json"],
      ["api", "-X", "POST", "-X", "GET", "repos/acme/app/issues"],
      ["api", "--method", "post", "repos/acme/app/hooks"],
      ["api", "-X", "POST", "orgs/acme/repos", "-f", "name=x"],
    ]) {
      denied(argv);
    }
  });

  it("denies graphql, absolute URLs, hosts, headers, placeholders and odd endpoints", () => {
    for (const argv of [
      ["api", "graphql", "-f", "query=x"],
      ["api", "/graphql"],
      ["api", "https://api.github.com/repos/acme/app"],
      ["api", "//evil.test/repos/acme/app"],
      ["api", "repos/acme/app", "--hostname", "evil.test"],
      ["api", "repos/acme/app", "-H", "Authorization: Bearer x"],
      ["api", "repos/acme/app", "--header=X-HTTP-Method-Override: DELETE"],
      ["api", "repos/{owner}/{repo}/pulls"],
      ["api", "repos/:owner/:repo/pulls"],
      ["api", "repos/acme/app/../other/pulls"],
      ["api", "repos/acme/app/%2e%2e/x"],
      ["api", "repos/acme//app"],
      ["api", "user"],
      ["api", "repositories/1"],
      ["api", "repos/acme"],
      ["api", "repos/acme/app/pulls#frag"],
      ["api"],
      ["api", "repos/acme/app", "repos/acme/app"],
      ["api", "repos/acme/app", "--bogus"],
      ["api", "repos/acme/app\nx"],
    ]) {
      denied(argv);
    }
  });

  it("enforces repo scope in the endpoint", () => {
    denied(["api", "repos/acme/other/pulls"]);
    denied(["api", "repos/other/app"]);
    allowed(["api", "repos/ACME/APP/pulls"]);
    allowed(["api", "repos/widgets/z/issues"]);
  });

  it("owner and search endpoints need wide scope", () => {
    denied(["api", "orgs/acme/repos"]);
    denied(["api", "search/code?q=x"]);
    allowed(["api", "orgs/widgets/repos"]);
    allowed(["api", "users/WIDGETS"]);
    allowed(["api", "search/issues?q=x"], { methods: ["*"], paths: ["/**"] });
    denied(["api", "search/issues?q=x"], {
      methods: ["*"],
      paths: ["/widgets/**"],
    });
  });
});

describe("denied decisions are audit-safe", () => {
  it("form only ever holds plain subcommand words", () => {
    expect(denied(["auth", "token"]).form).toBe("auth token");
    expect(denied(["repo", "delete", "acme/app"]).form).toBe("repo delete");
    expect(denied(["api", "https://x.test/?t=secret"]).form).toBe("api");
    expect(denied(["--token=secret"]).form).toBe("(unparsed)");
    expect(denied(["pr", "view", "-R", "evil/other"]).form).toBe("pr view");
    expect(denied(["Secret-Value", "x"]).form).toBe("(unparsed)");
  });
});

describe("parseGhExecBody", () => {
  it("parses a valid body", () => {
    expect(
      parseGhExecBody(
        JSON.stringify({ argv: ["pr", "view"], cwd: "/tmp", owner: "acme" }),
      ),
    ).toEqual({
      argv: ["pr", "view"],
      cwd: "/tmp",
      owner: "acme",
    });
  });

  it("rejects malformed bodies and ignores a bad owner hint", () => {
    for (const body of [
      "nope",
      "null",
      JSON.stringify({ argv: "pr", cwd: "/tmp" }),
      JSON.stringify({ argv: [1], cwd: "/tmp" }),
      JSON.stringify({ argv: [], cwd: "rel" }),
      JSON.stringify({ argv: ["a\u0000"], cwd: "/tmp" }),
    ]) {
      expect(parseGhExecBody(body)).toBeNull();
    }
    expect(
      parseGhExecBody(JSON.stringify({ argv: [], cwd: "/tmp", owner: "../x" }))
        ?.owner,
    ).toBeNull();
  });
});

describe("frames", () => {
  it("round-trips, splitting across chunk boundaries", () => {
    const a = encodeGhFrame(GH_FRAME_STDOUT, new TextEncoder().encode("out"));
    const b = encodeGhFrame(GH_FRAME_STDERR, new TextEncoder().encode("err"));
    const c = encodeGhExitFrame(7);
    const all = new Uint8Array([...a, ...b, ...c]);
    const d = new GhFrameDecoder();
    const frames = [];
    for (let i = 0; i < all.length; i++)
      frames.push(...d.push(all.subarray(i, i + 1)));
    expect(
      frames.map((f) => [f.stream, new TextDecoder().decode(f.payload)]),
    ).toEqual([
      [1, "out"],
      [2, "err"],
      [3, "7"],
    ]);
    expect(d.idle).toBe(true);
  });

  it("keeps binary payloads intact and rejects garbage", () => {
    const bytes = new Uint8Array([0, 255, 10, 13]);
    expect(
      new GhFrameDecoder().push(encodeGhFrame(1, bytes))[0]?.payload,
    ).toEqual(bytes);
    expect(() =>
      new GhFrameDecoder().push(new Uint8Array([9, 0, 0, 0, 0])),
    ).toThrow();
    expect(() =>
      new GhFrameDecoder().push(new Uint8Array([1, 255, 255, 255, 255])),
    ).toThrow();
  });
});

describe("gh binary and env", () => {
  it("never resolves back to the wrapper", () => {
    const root = mkdtempSync(join(tmpdir(), "gh-resolve-"));
    const wrapperDir = join(root, "wrap");
    const realDir = join(root, "real");
    const linkDir = join(root, "link");
    for (const d of [wrapperDir, realDir, linkDir]) mkdirSync(d);
    writeFileSync(join(wrapperDir, "gh"), "#!/bin/sh\n");
    chmodSync(join(wrapperDir, "gh"), 0o755);
    writeFileSync(join(realDir, "gh"), "#!/bin/sh\n");
    chmodSync(join(realDir, "gh"), 0o755);
    symlinkSync(join(wrapperDir, "gh"), join(linkDir, "gh"));
    const path = [wrapperDir, linkDir, realDir].join(":");
    expect(resolveGhBinary(path, wrapperDir)).toBe(join(realDir, "gh"));
    expect(
      resolveGhBinary([wrapperDir, linkDir].join(":"), wrapperDir),
    ).toBeNull();
    expect(pathWithoutWrapper(`${wrapperDir}::${realDir}`, wrapperDir)).toBe(
      realDir,
    );
  });

  it("builds an env with the token and no other secret", () => {
    const env = buildGhEnv(
      "tok",
      {
        PATH: "/bin",
        HOME: "/h",
        LANG: "C",
        OTHER_SECRET: "s",
        GH_TOKEN: "old",
        GITHUB_TOKEN: "g",
      },
      null,
    );
    expect(env.GH_TOKEN).toBe("tok");
    expect(env.HOME).toBe("/h");
    expect(env.OTHER_SECRET).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(buildGhEnv("t", {}, "ghe.example.test").GH_HOST).toBe(
      "ghe.example.test",
    );
  });

  it("hides any git repository and gh config, and neutralises git config", () => {
    const env = buildGhEnv(
      "tok",
      {
        PATH: "/bin",
        GIT_CONFIG_GLOBAL: "/agent/.gitconfig",
        GH_REPO: "x/y",
        GIT_DIR: "/agent/.git",
        GIT_WORK_TREE: "/agent",
        GH_CONFIG_DIR: "/agent/.config/gh",
      },
      null,
    );
    expect(env.GIT_DIR).toBe(GH_NO_GIT_DIR);
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GH_CONFIG_DIR).toBe(GH_NO_CONFIG_DIR);
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_ASKPASS).toBe("false");
    expect(env.GH_REPO).toBeUndefined();
    expect(Number(env.GIT_CONFIG_COUNT)).toBe(GH_GIT_CONFIG_OVERRIDES.length);
    const overrides: Record<string, string> = {};
    for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i++) {
      overrides[env[`GIT_CONFIG_KEY_${i}`] as string] = env[
        `GIT_CONFIG_VALUE_${i}`
      ] as string;
    }
    expect(overrides["core.fsmonitor"]).toBe("false");
    expect(overrides["core.hooksPath"]).toBe("/dev/null");
    expect(overrides["credential.helper"]).toBe("");
  });

  it("pins gh's config and git dirs to paths that cannot be created", () => {
    expect(() => mkdirSync(GH_NO_CONFIG_DIR, { recursive: true })).toThrow();
    expect(() => mkdirSync(join(GH_NO_GIT_DIR, "x"))).toThrow();
    expect(GH_RUN_CWD).toBe("/");
  });

  it("ghHostFromUpstream", () => {
    expect(ghHostFromUpstream("https://github.com")).toBeNull();
    expect(ghHostFromUpstream("https://api.github.com/")).toBeNull();
    expect(ghHostFromUpstream("https://ghe.example.test/api/v3")).toBe(
      "ghe.example.test",
    );
    expect(ghHostFromUpstream("not a url")).toBeNull();
  });
});
