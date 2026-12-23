import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  breakDetailLines,
  Diagnostics,
  parseBreakReport,
  unclassifiedLines,
  verdictLine,
} from "./check-breaking-change-diag.ts";
import {
  changedFilesGitArgs,
  classifyDockerfile,
  type ConsumersClient,
  createConsumersClient,
  createTaskStoreClient,
  evaluate,
  HELP_CATALOGUE_PATH,
  hasDataChange,
  hasMajorMarker,
  hasSquawkSuppression,
  hasUniqueIndexCreation,
  interpretOasdiff,
  interpretSquawk,
  classifyTemplates,
  isMigrationSql,
  isTemplateFile,
  matchContractFiles,
  parseContractPaths,
  parseDiffNames,
  parseHelpAnchors,
  run,
  templatePlaceholders,
  SQUAWK_BREAKING_RULES,
  type SquawkOutcome,
  type Task,
  type TaskStoreClient,
  uncoveredSchemaFiles,
} from "./check-breaking-change.ts";

const REPO = "acme/upstream";
const SECRET_REPOS = ["acme/secret-consumer", "acme/other-consumer"];
const PATHS = [
  "admin/prisma/schema",
  "chat/prisma/migrations",
  "admin/openapi.platform.json",
  "chat/openapi.json",
];

function fakes(opts: {
  pr?: Task[];
  byRepo?: Record<string, Task[]>;
  consumers?: string[];
}) {
  const taskStore: TaskStoreClient = {
    tasksForPr: async () => opts.pr ?? [],
    tasksForRepo: async (r) => opts.byRepo?.[r] ?? [],
  };
  const consumers: ConsumersClient = {
    downstreamRepos: async () => opts.consumers ?? SECRET_REPOS,
  };
  return { taskStore, consumers };
}
const noLeak = (messages: string[]) => {
  const out = messages.join("\n");
  for (const r of SECRET_REPOS) expect(out).not.toContain(r.split("/")[1]);
};

describe("change detection", () => {
  test("matches files and directory prefixes only", () => {
    expect(
      matchContractFiles(
        [
          "admin/prisma/schema/a.prisma",
          "admin/openapi.platform.json",
          "admin/prisma/schemax/b",
          "README.md",
        ],
        PATHS,
      ),
    ).toEqual(["admin/prisma/schema/a.prisma", "admin/openapi.platform.json"]);
    expect(matchContractFiles(["README.md"], PATHS)).toEqual([]);
  });
  test("parses config and diff output", () => {
    expect(parseContractPaths('{"paths":["a"]}')).toEqual(["a"]);
    expect(() => parseContractPaths('{"paths":[1]}')).toThrow();
    expect(parseDiffNames("a\n\n b \n")).toEqual(["a", "b"]);
  });
  test("the real contract config parses", async () => {
    const p = parseContractPaths(
      await Bun.file(".shipwright/contract.json").text(),
    );
    expect(p).toContain("admin/prisma/migrations");
  });
});

describe("evaluate", () => {
  test("fails when no task is linked, with plan guidance", async () => {
    const r = await evaluate({ repo: REPO, prNumber: 1, ...fakes({}) });
    expect(r.ok).toBe(false);
    expect(r.messages.join()).toContain("plan-session");
  });
  test("fails with only a count when downstream tasks are missing", async () => {
    const r = await evaluate({
      repo: REPO,
      prNumber: 1,
      ...fakes({
        pr: [{ id: "T-1" }],
        byRepo: {
          [SECRET_REPOS[0]]: [{ id: "D-1", dependencies: ["T-1@released"] }],
          [SECRET_REPOS[1]]: [{ id: "D-2", dependencies: ["T-1"] }],
        },
      }),
    });
    expect(r.ok).toBe(false);
    expect(r.messages.join()).toContain("1 downstream task(s) missing");
    noLeak(r.messages);
  });
  test("passes when every downstream repo has an @released dependent", async () => {
    const r = await evaluate({
      repo: REPO,
      prNumber: 1,
      ...fakes({
        pr: [{ id: "T-1" }],
        byRepo: Object.fromEntries(
          SECRET_REPOS.map((x) => [
            x,
            [{ id: `D-${x}`, dependencies: ["T-1@released"] }],
          ]),
        ),
      }),
    });
    expect(r.ok).toBe(true);
    noLeak(r.messages);
  });
  test("cancelled tasks do not count", async () => {
    const r = await evaluate({
      repo: REPO,
      prNumber: 1,
      ...fakes({
        pr: [{ id: "T-1" }],
        consumers: [SECRET_REPOS[0]],
        byRepo: {
          [SECRET_REPOS[0]]: [
            { id: "D", status: "cancelled", dependencies: ["T-1@released"] },
          ],
        },
      }),
    });
    expect(r.ok).toBe(false);
  });
  test("lookup errors fail closed without leaking the error", async () => {
    const r = await evaluate({
      repo: REPO,
      prNumber: 1,
      taskStore: {
        tasksForPr: async () => {
          throw new Error("GET https://x.example/secret-consumer 500 body");
        },
        tasksForRepo: async () => [],
      },
      consumers: { downstreamRepos: async () => [] },
    });
    expect(r.ok).toBe(false);
    expect(r.messages.join()).not.toContain("example");
    noLeak(r.messages);
  });
});

describe("clients", () => {
  test("task store client pages and filters by repo", async () => {
    const urls: string[] = [];
    const c = createTaskStoreClient("https://ts/", "tok", async (url, tok) => {
      urls.push(url);
      expect(tok).toBe("tok");
      return url.includes("cursor=n1")
        ? { tasks: [{ id: "B" }] }
        : { tasks: [{ id: "A" }], nextCursor: "n1" };
    });
    expect((await c.tasksForRepo("o/r")).map((t) => t.id)).toEqual(["A", "B"]);
    expect(urls[0]).toBe("https://ts/tasks?repo=o%2Fr");
    const pr = createTaskStoreClient("https://ts", "t", async () => ({
      tasks: [
        { id: "A", repo: "o/r" },
        { id: "B", repo: "o/else" },
      ],
    }));
    expect((await pr.tasksForPr("o/r", 5)).map((t) => t.id)).toEqual(["A"]);
  });
  test("consumers client accepts strings or objects", async () => {
    const c = createConsumersClient("https://c/", async (url) => {
      expect(url).toBe("https://c/api/consumers?upstream=o%2Fr");
      return { consumers: ["a/b", { repo: "c/d" }] };
    });
    expect(await c.downstreamRepos("o/r")).toEqual(["a/b", "c/d"]);
    const bare = createConsumersClient("https://c", async () => ["e/f"]);
    expect(await bare.downstreamRepos("o/r")).toEqual(["e/f"]);
  });
  test("consumers client sends its key as the bearer token, and none when unset", async () => {
    const seen: (string | undefined)[] = [];
    const get = async (_url: string, token?: string) => {
      seen.push(token);
      return ["a/b"];
    };
    await createConsumersClient("https://c", get, "k-1").downstreamRepos("o/r");
    await createConsumersClient("https://c", get).downstreamRepos("o/r");
    await createConsumersClient("https://c", get, "").downstreamRepos("o/r");
    expect(seen).toEqual(["k-1", undefined, undefined]);
  });
  test("consumers client throws on an unexpected response shape", async () => {
    for (const body of [{}, { error: "x" }, { consumers: "a/b" }, null, "x"]) {
      const c = createConsumersClient("https://c", async () => body);
      await expect(c.downstreamRepos("o/r")).rejects.toThrow(
        "unexpected consumers shape",
      );
    }
  });
  test("consumers client throws on malformed entries", async () => {
    for (const entry of [{}, { repo: "" }, { repo: 1 }, "", 7, null]) {
      const c = createConsumersClient("https://c", async () => ({
        consumers: ["a/b", entry],
      }));
      await expect(c.downstreamRepos("o/r")).rejects.toThrow(
        "unexpected consumer entry",
      );
    }
  });
  test("a malformed consumers response fails the gate closed", async () => {
    for (const body of [{}, { error: "x" }]) {
      const { taskStore } = fakes({ pr: [{ id: "T-1" }] });
      const r = await evaluate({
        repo: REPO,
        prNumber: 1,
        taskStore,
        consumers: createConsumersClient("https://c", async () => body),
      });
      expect(r.ok).toBe(false);
      expect(r.messages.join()).toContain("lookup is unavailable");
      noLeak(r.messages);
    }
  });
});

describe("run", () => {
  const base = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: REPO,
    PR_NUMBER: "7",
    PR_BASE_SHA: "a",
    PR_HEAD_SHA: "b",
  };
  const deps = (files: string[]) => ({
    contractPaths: PATHS,
    changedFiles: () => files,
  });
  test("push events are skipped", async () => {
    const r = await run({ GITHUB_EVENT_NAME: "push" }, deps(PATHS));
    expect(r.code).toBe(0);
  });
  test("no contract change passes without any secrets", async () => {
    const r = await run(base, deps(["README.md"]));
    expect(r.code).toBe(0);
  });
  test("contract change with missing config fails closed generically", async () => {
    const r = await run(
      base,
      deps(["chat/prisma/migrations/migration_lock.toml"]),
    );
    expect(r.code).toBe(1);
    noLeak(r.messages);
  });
  test("diff failure fails closed", async () => {
    const r = await run(base, {
      contractPaths: PATHS,
      changedFiles: () => {
        throw new Error("x");
      },
    });
    expect(r.code).toBe(1);
  });
  test("contract change evaluates via injected clients", async () => {
    const env = {
      ...base,
      SHIPWRIGHT_TASK_STORE_URL: "https://ts",
      SHIPWRIGHT_TASK_STORE_TOKEN: "t",
      DOWNSTREAM_CONSUMERS_URL: "https://c",
    };
    const bad = await run(env, {
      ...deps(["chat/prisma/migrations/migration_lock.toml"]),
      makeClients: () => fakes({ pr: [{ id: "T-1" }] }),
    });
    expect(bad.code).toBe(1);
    noLeak(bad.messages);
    const good = await run(env, {
      ...deps(["chat/prisma/migrations/migration_lock.toml"]),
      makeClients: () =>
        fakes({
          pr: [{ id: "T-1" }],
          consumers: [],
        }),
    });
    expect(good.code).toBe(0);
  });
});

const SPEC = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    openapi: "3.0.3",
    info: { title: "t", version: "1" },
    paths: {
      "/items": {
        get: { responses: { "200": { description: "ok" } } },
        ...extra,
      },
    },
  });

describe("OpenAPI classification", () => {
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: REPO,
    PR_NUMBER: "7",
    PR_BASE_SHA: "basesha",
    PR_HEAD_SHA: "headsha",
  };
  const pairingEnv = {
    ...env,
    SHIPWRIGHT_TASK_STORE_URL: "https://ts",
    SHIPWRIGHT_TASK_STORE_TOKEN: "t",
    DOWNSTREAM_CONSUMERS_URL: "https://c",
    PR_TITLE: "feat!: change",
    PR_BODY: "",
  };
  const mk = (
    files: string[],
    o: {
      specs?: Record<string, string | null>;
      oasdiff?: (
        a: string,
        b: string,
      ) => { status: number | null; error?: boolean };
      mergeBase?: (b: string, h: string) => string;
      makeClients?: () => ReturnType<typeof fakes>;
    } = {},
  ) => {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        contractPaths: [...PATHS, "admin/openapi.json"],
        changedFiles: () => files,
        mergeBase: o.mergeBase ?? (() => "mb"),
        readSpec: (rev: string, path: string) => {
          calls.push(`${rev}:${path}`);
          const v = o.specs?.[`${rev}:${path}`];
          return v === undefined ? null : v;
        },
        oasdiff: o.oasdiff ?? (() => ({ status: 0 })),
        makeClients: o.makeClients,
      },
    };
  };
  const real = (a: string, b: string) => {
    const A = JSON.parse(a).paths["/items"];
    const B = JSON.parse(b).paths["/items"];
    const removed = Object.keys(A).some((k) => !(k in B));
    const requiredAdded = Object.keys(B).some(
      (k) => B[k]?.requestBody?.required === true && !A[k]?.requestBody,
    );
    return { status: removed || requiredAdded ? 1 : 0 };
  };

  test("interprets exit codes: 0 clean, 1 breaking, other/spawn/signal failed", () => {
    expect(interpretOasdiff({ status: 0 })).toBe("clean");
    expect(interpretOasdiff({ status: 1 })).toBe("breaking");
    expect(interpretOasdiff({ status: 2 })).toBe("failed");
    expect(interpretOasdiff({ status: 100 })).toBe("failed");
    expect(interpretOasdiff({ status: null })).toBe("failed");
    expect(interpretOasdiff({ status: 1, error: true })).toBe("failed");
  });
  test("additive change passes with no pairing and no task-store env", async () => {
    const { deps } = mk(["admin/openapi.platform.json"], {
      specs: {
        "mb:admin/openapi.platform.json": SPEC(),
        "headsha:admin/openapi.platform.json": SPEC({
          post: { responses: { "201": { description: "c" } } },
        }),
      },
      oasdiff: real,
    });
    const r = await run(env, deps);
    expect(r.code).toBe(0);
    expect(r.messages.join()).toContain("non-breaking");
  });
  test("removed endpoint is breaking and applies pairing", async () => {
    const { deps } = mk(["chat/openapi.json"], {
      specs: {
        "mb:chat/openapi.json": SPEC({
          delete: { responses: { "204": { description: "d" } } },
        }),
        "headsha:chat/openapi.json": SPEC(),
      },
      oasdiff: real,
      makeClients: () => fakes({ pr: [] }),
    });
    const r = await run(pairingEnv, deps);
    expect(r.code).toBe(1);
    expect(r.messages.join()).toContain("no task is linked");
    const ok = await run(pairingEnv, {
      ...deps,
      makeClients: () => fakes({ pr: [{ id: "T-1" }], consumers: [] }),
    });
    expect(ok.code).toBe(0);
  });
  test("new required request field is breaking and keeps the downstream pairing rule", async () => {
    const withBody = (required: boolean) =>
      SPEC({
        post: {
          requestBody: {
            required,
            content: { "application/json": { schema: { type: "object" } } },
          },
          responses: { "201": { description: "c" } },
        },
      });
    const { deps } = mk(["admin/openapi.json"], {
      specs: {
        "mb:admin/openapi.json": SPEC({
          post: { responses: { "201": { description: "c" } } },
        }),
        "headsha:admin/openapi.json": withBody(true),
      },
      oasdiff: real,
    });
    const missing = await run(pairingEnv, {
      ...deps,
      makeClients: () => fakes({ pr: [{ id: "T-1" }] }),
    });
    expect(missing.code).toBe(1);
    expect(missing.messages.join()).toContain("2 downstream task(s) missing");
    noLeak(missing.messages);
    const covered = await run(pairingEnv, {
      ...deps,
      makeClients: () =>
        fakes({
          pr: [{ id: "T-1" }],
          byRepo: Object.fromEntries(
            SECRET_REPOS.map((r) => [
              r,
              [{ id: "D", dependencies: ["T-1@released"] }],
            ]),
          ),
        }),
    });
    expect(covered.code).toBe(0);
  });
  test("a spec new at head (absent at merge base) is non-breaking without running oasdiff", async () => {
    let ran = false;
    const { deps } = mk(["chat/openapi.json"], {
      specs: { "headsha:chat/openapi.json": SPEC() },
      oasdiff: () => {
        ran = true;
        return { status: 1 };
      },
    });
    const r = await run(env, deps);
    expect(r.code).toBe(0);
    expect(ran).toBe(false);
  });
  test("a spec deleted at head is treated as breaking", async () => {
    const { deps } = mk(["chat/openapi.json"], {
      specs: { "mb:chat/openapi.json": SPEC() },
    });
    const r = await run(env, deps);
    expect(r.code).toBe(1); // pairing needed, no env
  });
  test("base spec is read from the merge base, not the base sha", async () => {
    const { deps, calls } = mk(["chat/openapi.json"], {
      mergeBase: (b, h) => {
        expect([b, h]).toEqual(["basesha", "headsha"]);
        return "mergebasesha";
      },
      specs: {
        "mergebasesha:chat/openapi.json": SPEC(),
        "headsha:chat/openapi.json": SPEC(),
      },
    });
    const r = await run(env, deps);
    expect(r.code).toBe(0);
    expect(calls).toContain("mergebasesha:chat/openapi.json");
    expect(calls.some((c) => c.startsWith("basesha:"))).toBe(false);
  });
  test.each([
    ["missing binary", () => ({ status: null, error: true })],
    ["unexpected exit code", () => ({ status: 2 })],
    ["killed by signal", () => ({ status: null })],
    [
      "runner throws",
      () => {
        throw new Error("https://secret-host body");
      },
    ],
  ])(
    "classifier failure (%s) fails closed with a generic message",
    async (_n, oasdiff) => {
      const { deps } = mk(["chat/openapi.json"], {
        specs: {
          "mb:chat/openapi.json": SPEC(),
          "headsha:chat/openapi.json": SPEC(),
        },
        oasdiff,
      });
      const r = await run(env, deps);
      expect(r.code).toBe(1);
      expect(r.messages.join()).toContain("could not classify");
      expect(r.messages.join()).not.toContain("secret-host");
    },
  );
  test("merge-base or read failure fails closed; missing classifier deps fail closed", async () => {
    const a = mk(["chat/openapi.json"], {
      mergeBase: () => {
        throw new Error("x");
      },
    });
    expect((await run(env, a.deps)).code).toBe(1);
    const r = await run(env, {
      contractPaths: PATHS,
      changedFiles: () => ["chat/openapi.json"],
    });
    expect(r.code).toBe(1);
  });
  test("paths with no classifier keep the touch => pairing rule, even with a clean spec", async () => {
    let ran = false;
    const { deps } = mk(
      ["chat/openapi.json", "chat/prisma/migrations/migration_lock.toml"],
      {
        specs: {
          "mb:chat/openapi.json": SPEC(),
          "headsha:chat/openapi.json": SPEC(),
        },
        oasdiff: () => {
          ran = true;
          return { status: 0 };
        },
        makeClients: () => fakes({ pr: [] }),
      },
    );
    const r = await run(pairingEnv, deps);
    expect(r.code).toBe(1);
    expect(r.messages.join()).toContain("no task is linked");
    expect(ran).toBe(false);
  });
  test("output is counts-only: no repo names, URLs or raw oasdiff output", async () => {
    const { deps } = mk(["chat/openapi.json"], {
      specs: {
        "mb:chat/openapi.json": SPEC(),
        "headsha:chat/openapi.json": SPEC(),
      },
      oasdiff: () => ({ status: 1 }),
      makeClients: () => fakes({ pr: [{ id: "T-1" }] }),
    });
    const r = await run(pairingEnv, deps);
    expect(r.code).toBe(1);
    const out = r.messages.join("\n");
    noLeak(r.messages);
    expect(out).not.toMatch(/https?:/);
    expect(out).toContain("2 downstream task(s) missing");
  });
});

describe("exported TypeScript classification", () => {
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: REPO,
    PR_NUMBER: "7",
    PR_BASE_SHA: "basesha",
    PR_HEAD_SHA: "headsha",
  };
  const pairingEnv = {
    ...env,
    SHIPWRIGHT_TASK_STORE_URL: "https://ts",
    SHIPWRIGHT_TASK_STORE_TOKEN: "t",
    DOWNSTREAM_CONSUMERS_URL: "https://c",
    PR_TITLE: "feat!: change",
    PR_BODY: "",
  };
  const TS_PATHS = [
    ...PATHS,
    "lib",
    "runtime",
    "admin/src",
    "admin/package.json",
  ];
  const mk = (
    files: string[],
    o: {
      verdict?: "clean" | "breaking" | "failed";
      throws?: boolean;
      oasdiffStatus?: number;
    } = {},
  ) => {
    const calls: { mb: string; head: string }[] = [];
    let oasdiffRuns = 0;
    return {
      calls,
      oasdiffRuns: () => oasdiffRuns,
      deps: {
        contractPaths: TS_PATHS,
        changedFiles: () => files,
        mergeBase: () => "mb",
        readSpec: () => "{}",
        oasdiff: () => {
          oasdiffRuns++;
          return { status: o.oasdiffStatus ?? 0 };
        },
        exportsClassifier: (mb: string, head: string) => {
          calls.push({ mb, head });
          if (o.throws) throw new Error("boom");
          return o.verdict ?? "clean";
        },
        makeClients: () => fakes({ pr: [] }),
      },
    };
  };

  test("a clean (additive or non-breaking) change passes with no pairing and no task-store env", async () => {
    const { deps, calls } = mk(["lib/http.ts", "runtime/claude.ts"]);
    const r = await run(env, deps);
    expect(r.code).toBe(0);
    expect(r.messages.join("\n")).toContain(
      "exported TypeScript surface change is non-breaking",
    );
    expect(calls).toEqual([{ mb: "mb", head: "headsha" }]);
  });
  test("a breaking change applies today's pairing rule", async () => {
    const { deps } = mk(["admin/src/agents.ts"], { verdict: "breaking" });
    const r = await run(pairingEnv, deps);
    expect(r.code).toBe(1);
    expect(r.messages.join()).toContain("no task is linked");
  });
  test("a failed classifier fails closed, with and without a throw", async () => {
    for (const o of [{ verdict: "failed" as const }, { throws: true }]) {
      const r = await run(env, mk(["lib/http.ts"], o).deps);
      expect(r.code).toBe(1);
      expect(r.messages.join()).toContain(
        "could not classify the exported TypeScript surface",
      );
    }
  });
  test("a missing classifier or merge-base dep fails closed", async () => {
    const { deps } = mk(["lib/http.ts"]);
    expect(
      (await run(env, { ...deps, exportsClassifier: undefined })).code,
    ).toBe(1);
    expect((await run(env, { ...deps, mergeBase: undefined })).code).toBe(1);
  });
  test("non-test, non-TS files under the exported dirs are unclassified and need pairing", async () => {
    for (const f of [
      "runtime/Dockerfile",
      "admin/src/theme-tokens.json",
      "admin/src/brand-tokens.json",
      "lib/web/app.js",
    ]) {
      const { deps, calls } = mk([f]);
      const r = await run(pairingEnv, deps);
      expect(r.code).toBe(1);
      expect(r.messages.join()).toContain("no task is linked");
      expect(calls).toEqual([]);
    }
    // Alongside a clean TS change it still needs pairing.
    const mixed = await run(
      pairingEnv,
      mk(["lib/http.ts", "runtime/Dockerfile"]).deps,
    );
    expect(mixed.code).toBe(1);
  });
  describe("runtime/Dockerfile digest-only classification", () => {
    const D = "runtime/Dockerfile";
    const H1 = "a".repeat(64);
    const H2 = "b".repeat(64);
    const df = (digest: string, tag = "1.4.5-slim", extra = "") =>
      `ARG X=1${extra}\nFROM reg/bun:${tag}@sha256:${digest} AS base\nCOPY --from=reg/uv:0.9.0@sha256:${digest} /uv /bin/\nRUN true\n`;
    const withDf = (before: string | null, after: string | null) => {
      const m = mk([D]);
      return {
        ...m,
        deps: {
          ...m.deps,
          readSpec: (rev: string) => (rev === "mb" ? before : after),
        },
      };
    };
    const ghEnv = { ...pairingEnv, PR_BASE_SHA: "base", PR_HEAD_SHA: "head" };

    test("digest-only change passes with no linked task", async () => {
      const { deps } = withDf(df(H1), df(H2));
      const r = await run(ghEnv, deps);
      expect(r.code).toBe(0);
      expect(r.messages.join("\n")).toContain("only updates image digests");
    });
    test("a tag change needs pairing", async () => {
      const { deps } = withDf(df(H1), df(H2, "1.5.0-slim"));
      const r = await run(ghEnv, deps);
      expect(r.code).toBe(1);
      expect(r.messages.join()).toContain("no task is linked");
    });
    test("a mixed digest and ARG change needs pairing", async () => {
      const { deps } = withDf(df(H1), df(H2).replace("ARG X=1", "ARG X=2"));
      const r = await run(ghEnv, deps);
      expect(r.code).toBe(1);
      expect(r.messages.join()).toContain("no task is linked");
    });
    test("added/removed stage lines and a new or deleted file need pairing", () => {
      const d = { mergeBase: () => "mb" };
      const cls = (a: string | null, b: string | null) =>
        classifyDockerfile("b", "h", {
          ...d,
          readSpec: (rev: string) => (rev === "mb" ? a : b),
        });
      expect(cls(df(H1), `${df(H2)}FROM base AS extra\n`)).toBe(
        "needs-pairing",
      );
      expect(cls(null, df(H1))).toBe("needs-pairing");
      expect(cls(df(H1), null)).toBe("needs-pairing");
      expect(cls(df(H1), df(H1))).toBe("needs-pairing");
      expect(cls(df(H1), df(H2))).toBe("digest-only");
    });
    test("a prefix or trailing-text change alongside a digest change needs pairing", () => {
      const cls = (b: string) =>
        classifyDockerfile("b", "h", {
          mergeBase: () => "mb",
          readSpec: (rev: string) => (rev === "mb" ? df(H1) : b),
        });
      expect(cls(df(H2).replace("AS base", "AS other"))).toBe("needs-pairing");
      expect(cls(df(H2).replace("/uv /bin/", "/uv /usr/bin/"))).toBe(
        "needs-pairing",
      );
      expect(
        cls(df(H2).replace("FROM reg/", "FROM --platform=linux/arm64 reg/")),
      ).toBe("needs-pairing");
    });
    test("a malformed digest, unreadable file or missing dep fails closed", async () => {
      const bad = withDf(df(H1), df("zz"));
      const r = await run(ghEnv, bad.deps);
      expect(r.code).toBe(1);
      expect(r.messages.join()).toContain("failing closed");
      expect(r.messages.join()).not.toContain("no task is linked");
      const thrown = withDf(df(H1), df(H2));
      const t = await run(ghEnv, {
        ...thrown.deps,
        readSpec: () => {
          throw new Error("git");
        },
      });
      expect(t.code).toBe(1);
      expect(t.messages.join()).toContain("failing closed");
      expect(classifyDockerfile("b", "h", {})).toBe("failed");
    });
    test("digest-only Dockerfile alongside another unclassified file still needs pairing", async () => {
      const m = mk([D, "lib/web/app.js"]);
      const r = await run(ghEnv, {
        ...m.deps,
        readSpec: (rev: string) => (rev === "mb" ? df(H1) : df(H2)),
      });
      expect(r.code).toBe(1);
    });
  });
  describe("workspace templates", () => {
    const T = "runtime/workspace/RUNTIME.md.template";
    const A = "agent-types/specialist/templates/SOUL.md.template";
    const tmpl = (files: string[], specs: Record<string, string | null>) => {
      const m = mk(files);
      return {
        ...m,
        deps: {
          ...m.deps,
          readSpec: (rev: string, path: string) =>
            specs[`${rev}:${path}`] ?? null,
        },
      };
    };
    test("recognises template paths only", () => {
      expect(isTemplateFile(T)).toBe(true);
      expect(isTemplateFile(A)).toBe(true);
      expect(
        isTemplateFile("runtime/workspace-codex/RUNTIME.md.template"),
      ).toBe(true);
      expect(isTemplateFile("runtime/workspace/nested/x.template")).toBe(false);
      expect(isTemplateFile("runtime/Dockerfile")).toBe(false);
    });
    test("extracts {{NAME}} placeholders", () => {
      expect([...templatePlaceholders("a {{ X }} b {{Y}} {z} ${W}")]).toEqual([
        "X",
        "Y",
      ]);
    });
    test("a wording edit passes with no pairing", async () => {
      const { deps } = tmpl([T], {
        [`mb:${T}`]: "hi {{X}}",
        [`headsha:${T}`]: "hello {{X}} there",
      });
      const r = await run(env, deps);
      expect(r.code).toBe(0);
      expect(r.messages.join("\n")).toContain(
        "workspace template change is non-breaking",
      );
    });
    test("adding a template or a placeholder passes", () => {
      const deps = {
        mergeBase: () => "mb",
        readSpec: (rev: string) => (rev === "mb" ? null : "{{X}}"),
      };
      expect(classifyTemplates([T], "b", "h", deps)).toBe("clean");
      expect(
        classifyTemplates([T], "b", "h", {
          mergeBase: () => "mb",
          readSpec: (rev: string) => (rev === "mb" ? "a" : "a {{X}}"),
        }),
      ).toBe("clean");
    });
    test("deleting or renaming a template needs pairing", async () => {
      const del = tmpl([T], { [`mb:${T}`]: "x" });
      expect(classifyTemplates([T], "b", "h", del.deps)).toBe("breaking");
      const renamed = tmpl([T, "runtime/workspace/NEW.md.template"], {
        [`mb:${T}`]: "x",
        "headsha:runtime/workspace/NEW.md.template": "x",
      });
      expect((await run(env, renamed.deps)).code).toBe(1);
    });
    test("removing a placeholder needs pairing", async () => {
      const { deps } = tmpl([A], {
        [`mb:${A}`]: "{{X}} {{Y}}",
        [`headsha:${A}`]: "{{X}}",
      });
      expect(
        (
          await run(
            { ...env, PR_NUMBER: "1" },
            { ...deps, contractPaths: ["agent-types"] },
          )
        ).code,
      ).toBe(1);
    });
    test("a classifier error fails closed", async () => {
      const m = tmpl([T], {});
      const deps = {
        ...m.deps,
        readSpec: () => {
          throw new Error("boom");
        },
      };
      const r = await run(env, deps);
      expect(r.code).toBe(1);
      expect(r.messages.join("\n")).toContain("failing closed");
      expect(classifyTemplates([T], "b", "h", {})).toBe("failed");
    });
    test("the real contract config classifies agent-types templates", async () => {
      const contractPaths = parseContractPaths(
        readFileSync(
          join(import.meta.dir, "..", ".shipwright/contract.json"),
          "utf8",
        ),
      );
      const withReal = (
        files: string[],
        specs: Record<string, string | null>,
      ) => ({ ...tmpl(files, specs).deps, contractPaths });
      const dropped = await run(
        pairingEnv,
        withReal([A], {
          [`mb:${A}`]: "{{X}} {{Y}}",
          [`headsha:${A}`]: "{{X}}",
        }),
      );
      expect(dropped.code).toBe(1);
      expect(dropped.messages.join()).not.toContain(
        "no contract paths changed",
      );
      const deleted = await run(
        pairingEnv,
        withReal([A], { [`mb:${A}`]: "x" }),
      );
      expect(deleted.code).toBe(1);
      const reworded = await run(
        env,
        withReal([A], { [`mb:${A}`]: "a {{X}}", [`headsha:${A}`]: "b {{X}}" }),
      );
      expect(reworded.code).toBe(0);
      expect(reworded.messages.join("\n")).toContain(
        "workspace template change is non-breaking",
      );
      // Other files under agent-types are unclassified and need pairing.
      const other = await run(
        pairingEnv,
        withReal(["agent-types/specialist/config.json"], {}),
      );
      expect(other.code).toBe(1);
    });
    test("changed-file git args list a rename as a delete plus an add", () => {
      expect(changedFilesGitArgs("b", "h")).toEqual([
        "diff",
        "--name-only",
        "--no-renames",
        "b...h",
      ]);
      const dir = mkdtempSync(join(tmpdir(), "bc-rename-"));
      try {
        const git = (...a: string[]) => {
          const r = spawnSync(
            "git",
            ["-c", "user.name=t", "-c", "user.email=t@t", ...a],
            { cwd: dir, encoding: "utf8" },
          );
          expect(r.status).toBe(0);
          return r.stdout.trim();
        };
        git("init", "-q");
        mkdirSync(join(dir, "runtime/workspace"), { recursive: true });
        writeFileSync(join(dir, T), "same {{X}} body\n".repeat(20));
        git("add", "-A");
        git("commit", "-qm", "base");
        const baseSha = git("rev-parse", "HEAD");
        git("mv", T, "runtime/workspace/NEW.md.template");
        git("commit", "-qm", "rename");
        const r = spawnSync(
          "git",
          changedFilesGitArgs(baseSha, git("rev-parse", "HEAD")),
          { cwd: dir, encoding: "utf8" },
        );
        expect(parseDiffNames(r.stdout).sort()).toEqual([
          "runtime/workspace/NEW.md.template",
          T,
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    test("a template plus an unclassified path keeps touch => pairing", async () => {
      const { deps } = tmpl([T, "runtime/Dockerfile"], {
        [`mb:${T}`]: "a",
        [`headsha:${T}`]: "b",
      });
      expect((await run(env, deps)).code).toBe(1);
    });
  });
  test("tests, fixtures, test-support and .d.ts under the exported dirs are unaffected and never classified", async () => {
    const { deps, calls } = mk([
      "lib/http.unit.test.ts",
      "runtime/fixtures/a.fixtures.ts",
      "admin/src/fixtures/k8s-cassette.json",
      "lib/test-support/a.ts",
      "lib/types.d.ts",
      "admin/src/x.integration.test.ts",
      "README.md",
    ]);
    const r = await run(env, deps);
    expect(r.code).toBe(0);
    expect(r.messages.join()).toContain("unaffected");
    expect(calls).toEqual([]);
  });
  test("a package.json exports change triggers the classifier", async () => {
    const { deps, calls } = mk(["lib/package.json"]);
    expect((await run(env, deps)).code).toBe(0);
    expect(calls).toHaveLength(1);
  });
  test("a PR touching only non-contract files never runs the classifier", async () => {
    const { deps, calls } = mk(["chat/src/x.ts", "scripts/a.ts"]);
    expect((await run(env, deps)).code).toBe(0);
    expect(calls).toEqual([]);
  });
  test("mixed OpenAPI + TS: every classifier must be clean to skip pairing", async () => {
    const files = ["chat/openapi.json", "lib/http.ts"];
    const clean = mk(files);
    const r = await run(env, clean.deps);
    expect(r.code).toBe(0);
    expect(clean.oasdiffRuns()).toBe(1);
    expect(clean.calls).toHaveLength(1);

    const tsBreaking = await run(
      pairingEnv,
      mk(files, { verdict: "breaking" }).deps,
    );
    expect(tsBreaking.code).toBe(1);
    expect(tsBreaking.messages.join()).toContain("no task is linked");

    const apiBreaking = await run(
      pairingEnv,
      mk(files, { oasdiffStatus: 1 }).deps,
    );
    expect(apiBreaking.code).toBe(1);
    expect(apiBreaking.messages.join()).toContain("no task is linked");

    const tsFailed = await run(env, mk(files, { verdict: "failed" }).deps);
    expect(tsFailed.code).toBe(1);
    expect(tsFailed.messages.join()).toContain("could not classify");
  });
  test("a path with no classifier still requires pairing and skips the classifiers", async () => {
    const { deps, calls } = mk(["lib/http.ts", "admin/prisma/schema/a.prisma"]);
    const r = await run(pairingEnv, deps);
    expect(r.code).toBe(1);
    expect(r.messages.join()).toContain("no task is linked");
    expect(calls).toEqual([]);
  });
  test("output stays counts-only", async () => {
    const { deps } = mk(["lib/http.ts"], { verdict: "breaking" });
    const r = await run(pairingEnv, {
      ...deps,
      makeClients: () => fakes({ pr: [{ id: "T-1" }] }),
    });
    noLeak(r.messages);
    expect(r.messages.join("\n")).toContain("2 downstream task(s) missing");
  });
});

describe("Prisma migration classification (squawk)", () => {
  const A = "admin/prisma/migrations";
  const mig = (name: string) => `${A}/${name}/migration.sql`;
  const fixture = (name: string) =>
    require("node:fs").readFileSync(mig(name), "utf8") as string;
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: REPO,
    PR_NUMBER: "7",
    PR_BASE_SHA: "basesha",
    PR_HEAD_SHA: "headsha",
  };
  const pairingEnv = {
    ...env,
    SHIPWRIGHT_TASK_STORE_URL: "https://ts",
    SHIPWRIGHT_TASK_STORE_TOKEN: "t",
    DOWNSTREAM_CONSUMERS_URL: "https://c",
    PR_TITLE: "feat!: change",
    PR_BODY: "",
  };
  const finding = (rule: string) => ({
    file: "migration.sql",
    line: 1,
    column: 0,
    level: "Warning",
    message: "m",
    note: null,
    help: null,
    rule_name: rule,
    column_end: 1,
    line_end: 1,
  });
  const out = (...rules: string[]): SquawkOutcome => ({
    status: rules.length ? 1 : 0,
    stdout: JSON.stringify(rules.map(finding)),
  });
  // Style/lock noise squawk adds to every migration.
  const noise = ["require-lock-timeout", "prefer-robust-stmts"];
  const mk = (
    files: string[],
    contents: Record<string, string | null>,
    squawk: (sql: string) => SquawkOutcome,
    makeClients?: () => ReturnType<typeof fakes>,
  ) => ({
    contractPaths: [
      "admin/prisma/schema",
      "admin/prisma/migrations",
      "chat/prisma/schema.prisma",
      "chat/prisma/migrations",
    ],
    changedFiles: () => files,
    readSpec: (rev: string, path: string) => {
      expect(rev).toBe("headsha");
      const v = contents[path];
      return v === undefined ? null : v;
    },
    squawk,
    makeClients,
  });

  test("allowlist is one config object with the agreed rules", () => {
    expect([...SQUAWK_BREAKING_RULES].sort()).toEqual(
      [
        "ban-drop-column",
        "ban-drop-table",
        "ban-drop-type",
        "ban-drop-constraint",
        "ban-drop-default",
        "renaming-column",
        "renaming-table",
        "renaming-object",
        "changing-column-type",
        "adding-not-nullable-field",
        "adding-required-field",
        "disallowed-unique-constraint",
        "ban-drop-not-null",
      ].sort(),
    );
    for (const r of SQUAWK_BREAKING_RULES) {
      expect(r).not.toMatch(
        /lock|timeout|^prefer-|^require-|constraint-missing/,
      );
    }
  });
  test("selects migration .sql files only", () => {
    expect(isMigrationSql(mig("x"))).toBe(true);
    expect(isMigrationSql("chat/prisma/migrations/x/migration.sql")).toBe(true);
    expect(isMigrationSql("chat/prisma/migrations/migration_lock.toml")).toBe(
      false,
    );
    expect(isMigrationSql("other/prisma/migrations/x/migration.sql")).toBe(
      false,
    );
  });
  test("interprets squawk output: exit 1 with findings is normal; parse/exit problems fail", () => {
    expect(interpretSquawk(out())).toEqual({ kind: "clean" });
    expect(interpretSquawk(out(...noise))).toEqual({ kind: "clean" });
    expect(interpretSquawk(out(...noise, "ban-drop-column"))).toEqual({
      kind: "breaking",
      rules: ["ban-drop-column"],
    });
    expect(interpretSquawk({ status: 0, stdout: "not json" }).kind).toBe(
      "failed",
    );
    expect(interpretSquawk({ status: 1, stdout: "{}" }).kind).toBe("failed");
    expect(interpretSquawk({ status: 2, stdout: "[]" }).kind).toBe("failed");
    expect(interpretSquawk({ status: null, stdout: "[]" }).kind).toBe("failed");
    expect(interpretSquawk({ status: 1, stdout: "[]", error: true }).kind).toBe(
      "failed",
    );
    expect(interpretSquawk({ status: 1, stdout: "[]" }).kind).toBe("failed");
    expect(interpretSquawk(out("syntax-error")).kind).toBe("failed");
    expect(interpretSquawk({ status: 1, stdout: '[{"x":1}]' }).kind).toBe(
      "failed",
    );
  });
  test("a wider allowlist is a one-line config change", () => {
    expect(
      interpretSquawk(out("require-lock-timeout"), ["require-lock-timeout"]),
    ).toEqual({ kind: "breaking", rules: ["require-lock-timeout"] });
  });
  test("additive migration passes with no pairing and no task-store env", async () => {
    const name = "20261204000000_add_agent_github_app";
    const r = await run(
      env,
      mk([mig(name)], { [mig(name)]: fixture(name) }, (sql) => {
        expect(sql).toContain("CREATE TABLE");
        return out(
          ...noise,
          "prefer-bigint-over-int",
          "adding-foreign-key-constraint",
        );
      }),
    );
    expect(r.code).toBe(0);
    expect(r.messages.join()).toContain("non-breaking");
  });
  test.each([
    ["drop column", "20261030000000_drop_agent_type_name", "ban-drop-column"],
    [
      "drop table",
      "20260701010000_drop_chat_threads_messages",
      "ban-drop-table",
    ],
    [
      "rename",
      "20261201000000_rename_user_notification_prefs_to_user_prefs",
      "renaming-table",
    ],
    [
      "type change",
      "20261009000000_chat_token_usage_bigint",
      "changing-column-type",
    ],
    [
      "SET NOT NULL",
      "20260727120000_add_not_null_to_agent_author_allowlist",
      "adding-not-nullable-field",
    ],
  ])("%s migration is breaking and applies pairing", async (_n, name, rule) => {
    const deps = mk(
      [mig(name)],
      { [mig(name)]: fixture(name) },
      () => out(...noise, rule),
      () => fakes({ pr: [] }),
    );
    const r = await run(pairingEnv, deps);
    expect(r.code).toBe(1);
    expect(r.messages.join()).toContain("no task is linked");
    const ok = await run(pairingEnv, {
      ...deps,
      makeClients: () => fakes({ pr: [{ id: "T-1" }], consumers: [] }),
    });
    expect(ok.code).toBe(0);
  });
  test("lock-only and style-only findings pass", async () => {
    const name = "20261030000000_drop_agent_type_name";
    const r = await run(
      env,
      mk([mig(name)], { [mig(name)]: "SELECT 1;" }, () =>
        out(
          "require-lock-timeout",
          "require-statement-timeout",
          "prefer-robust-stmts",
        ),
      ),
    );
    expect(r.code).toBe(0);
  });
  test("only changed migrations are linted; deleted ones are ignored", async () => {
    const seen: string[] = [];
    const a = mig("a");
    const gone = mig("gone");
    const r = await run(
      env,
      mk([a, gone, "README.md"], { [a]: "SELECT 1;", [gone]: null }, (sql) => {
        seen.push(sql);
        return out();
      }),
    );
    expect(r.code).toBe(0);
    expect(seen).toEqual(["SELECT 1;"]);
  });
  test.each([
    ["spawn error", () => ({ status: null, stdout: "", error: true })],
    ["unexpected exit", () => ({ status: 3, stdout: "[]" })],
    ["unparseable JSON", () => ({ status: 1, stdout: "oops" })],
    ["syntax error finding", () => out("syntax-error")],
    [
      "runner throws",
      () => {
        throw new Error("https://secret-host");
      },
    ],
  ])("squawk failure (%s) fails closed", async (_n, squawk) => {
    const a = mig("a");
    const r = await run(env, mk([a], { [a]: "SELECT 1;" }, squawk));
    expect(r.code).toBe(1);
    expect(r.messages.join()).toContain("could not classify");
    expect(r.messages.join()).not.toContain("secret-host");
  });
  test.each([
    [
      "inline rule ignore",
      '-- squawk-ignore ban-drop-column\nALTER TABLE "a" DROP COLUMN "b";',
    ],
    ["file ignore", '-- squawk-ignore-file\nALTER TABLE "a" DROP COLUMN "b";'],
    [
      "file ignore, no space",
      '--squawk-ignore-file\nALTER TABLE "a" DROP COLUMN "b";',
    ],
    [
      "block comment ignore",
      '/* squawk-ignore-file */\nALTER TABLE "a" DROP COLUMN "b";',
    ],
    [
      "upper case",
      '-- SQUAWK-IGNORE ban-drop-column\nALTER TABLE "a" DROP COLUMN "b";',
    ],
  ])(
    "squawk suppression comment (%s) fails closed without trusting squawk",
    async (_n, sql) => {
      expect(hasSquawkSuppression(sql)).toBe(true);
      const a = mig("a");
      let ran = false;
      // squawk would honour the comment and report nothing: the gate must not.
      const r = await run(
        env,
        mk([a], { [a]: sql }, () => {
          ran = true;
          return out();
        }),
      );
      expect(r.code).toBe(1);
      expect(r.messages.join()).toContain("squawk-ignore");
      expect(ran).toBe(false);
    },
  );
  // squawk-cli 2.75.0 output (empty config) for the SQL Prisma emits.
  const uniqueSql = 'CREATE UNIQUE INDEX "a_y_key" ON "a"("y");';
  const indexSql = 'CREATE INDEX "a_z_idx" ON "a"("z");';
  const dropNotNullSql = 'ALTER TABLE "a" ALTER COLUMN "x" DROP NOT NULL;';
  const indexNoise = [
    ...noise,
    "require-concurrent-index-creation",
    "require-statement-timeout",
  ];
  test.each([
    ["Prisma unique index", uniqueSql, () => out(...indexNoise)],
    [
      "Prisma DROP NOT NULL",
      dropNotNullSql,
      () => out(...noise, "ban-drop-not-null"),
    ],
  ])(
    "%s migration is breaking and applies pairing",
    async (_n, sql, squawk) => {
      const a = mig("a");
      const noEnv = await run(env, mk([a], { [a]: sql }, squawk));
      expect(noEnv.code).toBe(1);
      expect(noEnv.messages.join()).not.toContain("non-breaking");
      const unpaired = await run(
        pairingEnv,
        mk([a], { [a]: sql }, squawk, () => fakes({ pr: [] })),
      );
      expect(unpaired.code).toBe(1);
      expect(unpaired.messages.join()).toContain("no task is linked");
      const paired = await run(
        pairingEnv,
        mk([a], { [a]: sql }, squawk, () =>
          fakes({ pr: [{ id: "T-1" }], consumers: [] }),
        ),
      );
      expect(paired.code).toBe(0);
    },
  );
  test("a plain non-unique index stays non-breaking", async () => {
    expect(hasUniqueIndexCreation(indexSql)).toBe(false);
    const a = mig("a");
    const r = await run(
      env,
      mk([a], { [a]: indexSql }, () => out(...indexNoise)),
    );
    expect(r.code).toBe(0);
    expect(r.messages.join()).toContain("non-breaking");
  });
  test.each([
    ["Prisma form", uniqueSql],
    [
      "lower case, concurrently",
      'create  unique\nindex concurrently "k" on "a"("y");',
    ],
    ["after a block comment", `/* note */ ${uniqueSql}`],
    ["after a line comment", `-- note\n${uniqueSql}`],
    ["after a quoted --", `SELECT '--'; ${uniqueSql}`],
  ])("detects a unique index (%s)", (_n, sql) => {
    expect(hasUniqueIndexCreation(sql)).toBe(true);
  });
  test.each([
    ["line comment", `-- ${uniqueSql}\n${indexSql}`],
    ["block comment", `/* ${uniqueSql} */\n${indexSql}`],
    ["nested block comment", `/* a /* b */ ${uniqueSql} */\n${indexSql}`],
  ])("a unique index in a %s does not count", async (_n, sql) => {
    expect(hasUniqueIndexCreation(sql)).toBe(false);
    const a = mig("a");
    const r = await run(
      env,
      mk([a], { [a]: sql }, () => out(...indexNoise)),
    );
    expect(r.code).toBe(0);
  });
  test.each([
    [
      "new table, Prisma form",
      `CREATE TABLE "a" ("y" TEXT);\n${uniqueSql}`,
      false,
    ],
    [
      "new unquoted table",
      "CREATE TABLE a (y TEXT);\nCREATE UNIQUE INDEX k ON A (y);",
      false,
    ],
    ["other table", `CREATE TABLE "b" ("y" TEXT);\n${uniqueSql}`, true],
    [
      "case-sensitive quoted name",
      `CREATE TABLE "A" ("y" TEXT);\n${uniqueSql}`,
      true,
    ],
    [
      "IF NOT EXISTS table",
      `CREATE TABLE IF NOT EXISTS "a" ("y" TEXT);\n${uniqueSql}`,
      true,
    ],
    [
      "one new, one existing",
      `CREATE TABLE "b" ("y" TEXT);\nCREATE UNIQUE INDEX "b_y_key" ON "b"("y");\n${uniqueSql}`,
      true,
    ],
    ["table only in a comment", `-- CREATE TABLE "a"\n${uniqueSql}`, true],
    ["unparseable target", "CREATE UNIQUE INDEX;", true],
  ])(
    "unique index exemption for tables created in the migration (%s)",
    (_n, sql, hit) => {
      expect(hasUniqueIndexCreation(sql)).toBe(hit);
    },
  );
  test.each([
    ["UPDATE", 'UPDATE "a" SET "x" = 1 WHERE "id" = 2;'],
    ["DELETE", 'DELETE FROM "a";'],
    ["TRUNCATE", 'TRUNCATE TABLE "a";'],
    ["lower case", 'delete from "a";'],
    [
      "backfill of a column the migration does not add",
      'UPDATE "a" SET "x" = "y";',
    ],
    [
      "conditional backfill of an added column",
      'ALTER TABLE "a" ADD COLUMN "x" TEXT;\nUPDATE "a" SET "x" = "y" WHERE "y" IS NOT NULL;',
    ],
    [
      "literal backfill of an added column",
      'ALTER TABLE "a" ADD COLUMN "x" TEXT;\nUPDATE "a" SET "x" = \'v\';',
    ],
    [
      "referential action beside a real DELETE",
      'ALTER TABLE "a" ADD FOREIGN KEY ("b") REFERENCES "b"("id") ON DELETE CASCADE;\nDELETE FROM "a";',
    ],
    ["after a comment", '-- note\nTRUNCATE "a";'],
  ])("data change is detected (%s)", (_n, sql) => {
    expect(hasDataChange(sql)).toBe(true);
  });
  test.each([
    [
      "ON DELETE / ON UPDATE actions",
      'ALTER TABLE "a" ADD CONSTRAINT "f" FOREIGN KEY ("b") REFERENCES "b"("id") ON DELETE CASCADE ON UPDATE\n  CASCADE;',
    ],
    [
      "backfill of an added column",
      'ALTER TABLE "a" ADD COLUMN "x" TEXT;\nUPDATE "a" SET "x" = "y";',
    ],
    [
      "backfill of an added column, unquoted",
      "ALTER TABLE a ADD COLUMN IF NOT EXISTS x TEXT;\nupdate a set X = y;",
    ],
    ["line comment", '-- DELETE FROM "a";\nSELECT 1;'],
    ["block comment", '/* UPDATE "a" SET "x" = 1; TRUNCATE "a"; */ SELECT 1;'],
    [
      "string literal",
      'ALTER TABLE "a" ADD COLUMN "s" TEXT DEFAULT \'delete\';',
    ],
    ["quoted identifier", 'ALTER TABLE "a" ADD COLUMN "update" TEXT;'],
  ])("no data change (%s)", (_n, sql) => {
    expect(hasDataChange(sql)).toBe(false);
  });
  test("a data-changing migration is classified breaking by the gate", async () => {
    const a = mig("a");
    const r = await run(
      env,
      mk([a], { [a]: 'DELETE FROM "a";' }, () => out()),
    );
    expect(r.code).toBe(1);
  });
  test("a commented-out statement and an exempt backfill stay clean", async () => {
    const a = mig("a");
    const sql =
      '-- DELETE FROM "a";\nALTER TABLE "a" ADD COLUMN "x" TEXT;\nUPDATE "a" SET "x" = "y";';
    const r = await run(
      env,
      mk([a], { [a]: sql }, () => out()),
    );
    expect(r.code).toBe(0);
  });
  test("missing squawk dependency fails closed", async () => {
    const a = mig("a");
    const deps = mk([a], { [a]: "SELECT 1;" }, () => out());
    const r = await run(env, { ...deps, squawk: undefined });
    expect(r.code).toBe(1);
  });
  test.each([["admin/prisma/schema/x.prisma"], ["chat/prisma/schema.prisma"]])(
    "schema-only change (%s) with no migration falls through to pairing",
    async (file) => {
      let ran = false;
      const squawk = () => {
        ran = true;
        return out();
      };
      // No task-store env: the pairing lookup cannot run, so it fails closed.
      const noEnv = await run(env, mk([file], {}, squawk));
      expect(noEnv.code).toBe(1);
      // Unpaired: no linked task.
      const unpaired = await run(
        pairingEnv,
        mk([file], {}, squawk, () => fakes({ pr: [] })),
      );
      expect(unpaired.code).toBe(1);
      expect(unpaired.messages.join()).toContain("no task is linked");
      // Paired: linked task, no outstanding downstream consumers.
      const paired = await run(
        pairingEnv,
        mk([file], {}, squawk, () =>
          fakes({ pr: [{ id: "T-1" }], consumers: [] }),
        ),
      );
      expect(paired.code).toBe(0);
      expect(ran).toBe(false);
    },
  );
  test("schema + migration in the same package is covered", async () => {
    const a = mig("a");
    const r = await run(
      env,
      mk(["admin/prisma/schema/x.prisma", a], { [a]: "SELECT 1;" }, () =>
        out(),
      ),
    );
    expect(r.code).toBe(0);
  });
  test("a migration in the other package does not cover a schema", async () => {
    const c = "chat/prisma/migrations/a/migration.sql";
    expect(uncoveredSchemaFiles(["admin/prisma/schema/x.prisma"], [c])).toEqual(
      ["admin/prisma/schema/x.prisma"],
    );
    const r = await run(
      env,
      mk(["admin/prisma/schema/x.prisma", c], { [c]: "SELECT 1;" }, () =>
        out(),
      ),
    );
    expect(r.code).toBe(1);
    const paired = await run(
      pairingEnv,
      mk(
        ["admin/prisma/schema/x.prisma", c],
        { [c]: "SELECT 1;" },
        () => out(),
        () => fakes({ pr: [{ id: "T-1" }], consumers: [] }),
      ),
    );
    expect(paired.code).toBe(0);
  });
  test("a deleted migration does not cover a schema change", async () => {
    const a = mig("a");
    const r = await run(
      env,
      mk(["admin/prisma/schema/x.prisma", a], { [a]: null }, () => out()),
    );
    expect(r.code).toBe(1);
  });
  test("schema + breaking migration needs pairing", async () => {
    const a = mig("a");
    const r = await run(
      pairingEnv,
      mk(
        ["admin/prisma/schema/x.prisma", a],
        { [a]: "x" },
        () => out("ban-drop-table"),
        () => fakes({ pr: [] }),
      ),
    );
    expect(r.code).toBe(1);
    expect(r.messages.join()).toContain("no task is linked");
  });
  test("mixed PR: clean migration plus breaking OpenAPI needs pairing; failed squawk fails closed", async () => {
    const a = mig("a");
    const base = mk(
      [a, "chat/openapi.json"],
      { [a]: "SELECT 1;" },
      () => out(),
      () => fakes({ pr: [] }),
    );
    const deps = {
      ...base,
      contractPaths: [...base.contractPaths, "chat/openapi.json"],
      mergeBase: () => "mb",
      readSpec: (rev: string, p: string) =>
        p === a ? "SELECT 1;" : rev === "mb" ? "{}" : '{"x":1}',
      oasdiff: () => ({ status: 1 }),
    };
    const r = await run(pairingEnv, deps);
    expect(r.code).toBe(1);
    expect(r.messages.join()).toContain("no task is linked");
    const f = await run(pairingEnv, {
      ...deps,
      squawk: () => ({ status: null, stdout: "" }),
    });
    expect(f.messages.join()).toContain("could not classify");
  });
  test("clean migration plus clean OpenAPI passes", async () => {
    const a = mig("a");
    const base = mk([a, "chat/openapi.json"], { [a]: "SELECT 1;" }, () =>
      out(),
    );
    const r = await run(env, {
      ...base,
      contractPaths: [...base.contractPaths, "chat/openapi.json"],
      mergeBase: () => "mb",
      readSpec: (_rev: string, p: string) => (p === a ? "SELECT 1;" : "{}"),
      oasdiff: () => ({ status: 0 }),
    });
    expect(r.code).toBe(0);
  });
  test("a migration plus an unclassified path keeps touch => pairing without running squawk", async () => {
    const a = mig("a");
    let ran = false;
    const r = await run(
      pairingEnv,
      mk(
        [a, "chat/prisma/migrations/migration_lock.toml"],
        { [a]: "SELECT 1;" },
        () => {
          ran = true;
          return out();
        },
        () => fakes({ pr: [] }),
      ),
    );
    expect(r.code).toBe(1);
    expect(ran).toBe(false);
  });
});

describe("help catalogue anchor pairing", () => {
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: REPO,
    PR_NUMBER: "7",
    PR_BASE_SHA: "basesha",
    PR_HEAD_SHA: "headsha",
  };
  const pairingEnv = {
    ...env,
    SHIPWRIGHT_TASK_STORE_URL: "https://ts",
    SHIPWRIGHT_TASK_STORE_TOKEN: "t",
    DOWNSTREAM_CONSUMERS_URL: "https://c",
    PR_TITLE: "feat!: change",
    PR_BODY: "",
  };
  const cat = (entries: [string, string, string][]) =>
    `export interface HelpEntry {\n  anchor: string;\n}\n\nexport const HELP_CATALOGUE = {\n${entries
      .map(
        ([k, summary, anchor]) =>
          `  ${k}: {\n    summary: "${summary}",\n    anchor: "${anchor}",\n  },\n`,
      )
      .join("")}} as const;\n`;
  const BASE = cat([
    ["a", "Alpha", "a"],
    ["b", "Beta", "b"],
  ]);
  const mk = (
    base: string | null | Error,
    head: string | null | Error,
    exportsVerdict: "clean" | "breaking" = "clean",
  ) => ({
    contractPaths: ["admin/src"],
    changedFiles: () => [HELP_CATALOGUE_PATH],
    mergeBase: () => "mb",
    readSpec: (rev: string) => {
      const v = rev === "mb" ? base : head;
      if (v instanceof Error) throw v;
      return v;
    },
    exportsClassifier: () => exportsVerdict,
    makeClients: () => fakes({ pr: [] }),
  });

  test("parses anchors only from the catalogue literal", () => {
    expect([...(parseHelpAnchors(BASE) ?? [])]).toEqual(["a", "b"]);
    expect(parseHelpAnchors("export const X = {};")).toBeNull();
    expect(parseHelpAnchors(cat([]))).toBeNull();
  });
  test("parses the defineHelp-wrapped literal", () => {
    const wrapped = cat([
      ["a", "Alpha", "a"],
      ["b", "Beta", "b"],
    ])
      .replace("HELP_CATALOGUE = {", "HELP_CATALOGUE = defineHelp({")
      .replace("} as const;", "});");
    expect([...(parseHelpAnchors(wrapped) ?? [])]).toEqual(["a", "b"]);
  });
  test("an added anchor applies the pairing rule", async () => {
    const head = cat([
      ["a", "Alpha", "a"],
      ["b", "Beta", "b"],
      ["c", "Gamma", "c"],
    ]);
    const r = await run(pairingEnv, mk(BASE, head));
    expect(r.code).toBe(1);
    expect(r.messages.join()).toContain("no task is linked");
  });
  test("a summary-only change and no change pass with no pairing", async () => {
    const edited = cat([
      ["a", "Alpha changed", "a"],
      ["b", "Beta", "b"],
    ]);
    for (const head of [edited, BASE]) {
      const r = await run(env, mk(BASE, head));
      expect(r.code).toBe(0);
      expect(r.messages.join()).toContain("adds no anchors");
    }
  });
  test("a renamed anchor is breaking (new value and exported classifier)", async () => {
    const head = cat([
      ["a", "Alpha", "a2"],
      ["b", "Beta", "b"],
    ]);
    expect((await run(pairingEnv, mk(BASE, head))).code).toBe(1);
    expect((await run(pairingEnv, mk(BASE, head, "breaking"))).code).toBe(1);
  });
  test("a removed anchor is breaking via the exported classifier", async () => {
    const head = cat([["a", "Alpha", "a"]]);
    expect((await run(pairingEnv, mk(BASE, head, "breaking"))).code).toBe(1);
  });
  test("an unreadable or unparseable catalogue fails closed with counts-only output", async () => {
    for (const [b, h] of [
      [null, BASE],
      [BASE, null],
      [BASE, new Error("secret-path boom")],
      ["not a catalogue", BASE],
      [BASE, "export const HELP_CATALOGUE = {\n} as const;\n"],
    ] as const) {
      const r = await run(env, mk(b, h));
      expect(r.code).toBe(1);
      const out = r.messages.join();
      expect(out).toContain("could not read or parse the help catalogue");
      expect(out).not.toContain("secret-path");
    }
  });
  test("a missing readSpec or mergeBase dep fails closed", async () => {
    const d = mk(BASE, BASE);
    expect((await run(env, { ...d, readSpec: undefined })).code).toBe(1);
    expect((await run(env, { ...d, mergeBase: undefined })).code).toBe(1);
  });
});

describe("failure diagnostics and phase timing", () => {
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: REPO,
    PR_NUMBER: "7",
    PR_BASE_SHA: "basesha",
    PR_HEAD_SHA: "headsha",
    SHIPWRIGHT_TASK_STORE_URL: "https://ts",
    SHIPWRIGHT_TASK_STORE_TOKEN: "t",
    DOWNSTREAM_CONSUMERS_URL: "https://c",
  };
  const SPEC_A = '{"openapi":"3.0.3"}';
  const base = (files: string[]) => ({
    contractPaths: [...PATHS, "lib", "admin/openapi.json"],
    changedFiles: () => files,
    mergeBase: () => "mb",
    readSpec: () => SPEC_A,
  });
  const mig = "chat/prisma/migrations/20260101000000_a/migration.sql";

  test("a failed exports verdict prints phase, status, timeout flag and output tail", async () => {
    const r = await run(env, {
      ...base(["lib/x.ts"]),
      exportsClassifier: (_mb, _head, diag) => {
        diag?.fail("detect", {
          status: 2,
          output: "line one\nTypeError: bad thing",
        });
        return "failed";
      },
    });
    const out = r.messages.join("\n");
    expect(r.code).toBe(1);
    expect(out).toContain("could not classify the exported TypeScript");
    expect(out).toContain("failing phase: detect");
    expect(out).toContain("exit status: 2");
    expect(out).toContain("timed out: no");
    expect(out).toContain("TypeError: bad thing");
  });

  test("a thrown exports classifier prints its message", async () => {
    const r = await run(env, {
      ...base(["lib/x.ts"]),
      exportsClassifier: () => {
        throw new Error("classifier blew up");
      },
    });
    expect(r.messages.join("\n")).toContain("classifier blew up");
  });

  test("an OpenAPI failure prints the oasdiff exit status and output", async () => {
    const r = await run(env, {
      ...base(["chat/openapi.json"]),
      oasdiff: () => ({ status: 3, output: "spec parse error" }),
    });
    const out = r.messages.join("\n");
    expect(r.code).toBe(1);
    expect(out).toContain("failing phase: oasdiff");
    expect(out).toContain("exit status: 3");
    expect(out).toContain("spec parse error");
  });

  test("an OpenAPI timeout is named", async () => {
    const r = await run(env, {
      ...base(["chat/openapi.json"]),
      oasdiff: () => ({
        status: null,
        signal: "SIGKILL",
        timedOut: true,
        error: true,
      }),
    });
    expect(r.messages.join("\n")).toContain("timed out: yes");
  });

  test("an OpenAPI error prints the message, with URLs and secrets removed", async () => {
    const r = await run(
      { ...env, MY_AUTH_TOKEN: "tok-12345" },
      {
        ...base(["chat/openapi.json"]),
        oasdiff: () => {
          throw new Error("failed https://secret-host/x with tok-12345");
        },
      },
    );
    const out = r.messages.join("\n");
    expect(out).toContain("failed <url> with <redacted>");
    expect(out).not.toContain("secret-host");
    expect(out).not.toContain("tok-12345");
  });

  test("a migration failure prints the squawk status and output", async () => {
    const r = await run(env, {
      ...base([mig]),
      squawk: () => ({ status: 3, stdout: "[]", output: "squawk crashed" }),
    });
    const out = r.messages.join("\n");
    expect(out).toContain("failing phase: squawk");
    expect(out).toContain("exit status: 3");
    expect(out).toContain("squawk crashed");
  });

  test("a migration error prints the message", async () => {
    const r = await run(env, {
      ...base([mig]),
      squawk: () => {
        throw new Error("squawk runner exploded");
      },
    });
    expect(r.messages.join("\n")).toContain("squawk runner exploded");
  });

  test("timings print on success and on failure, without repo names", async () => {
    let t = 0;
    const diag = new Diagnostics({ now: () => (t += 2000) });
    const ok = await run(env, {
      ...base(["chat/openapi.json", mig]),
      diag,
      oasdiff: () => ({ status: 0 }),
      squawk: () => ({ status: 0, stdout: "[]" }),
    });
    expect(ok.code).toBe(0);
    const out = ok.messages.join("\n");
    expect(out).toContain("phase oasdiff: 2.0s");
    expect(out).toContain("phase squawk: 2.0s");
    expect(out).toMatch(/total: \d+\.\ds/);

    const bad = await run(env, {
      ...base(["chat/openapi.json"]),
      oasdiff: () => ({ status: 1 }),
      makeClients: () => fakes({ pr: [{ id: "T-1" }] }),
    });
    expect(bad.code).toBe(1);
    const badOut = bad.messages.join("\n");
    expect(badOut).toContain("phase oasdiff: ");
    expect(badOut).toContain("phase downstream lookup: ");
    expect(badOut).toContain("total: ");
    noLeak(bad.messages);
  });

  test("a run that does no timed work prints no timing lines", async () => {
    const r = await run(env, { ...base(["README.md"]) });
    expect(r.messages.join("\n")).not.toContain("total:");
  });
});

describe("Diagnostics.fail message", () => {
  test("includes the underlying spawn error message", async () => {
    const { Diagnostics } = await import("./check-breaking-change-diag.ts");
    const d = new Diagnostics();
    d.fail(
      "oasdiff",
      { status: null, error: true, errorMessage: "spawn oasdiff ENOENT" },
      "oasdiff failed",
    );
    expect(d.failureLines().join("\n")).toContain(
      "oasdiff failed: spawn oasdiff ENOENT",
    );
  });
});

describe("per-surface verdicts and break detail", () => {
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    PR_BASE_SHA: "base",
    PR_HEAD_SHA: "head",
    PR_NUMBER: "7",
    GITHUB_REPOSITORY: REPO,
    SHIPWRIGHT_TASK_STORE_URL: "https://ts",
    SHIPWRIGHT_TASK_STORE_TOKEN: "t",
    DOWNSTREAM_CONSUMERS_URL: "https://c",
  };
  const REPORT = JSON.stringify({
    hasBreakingChanges: true,
    packages: [
      {
        packageName: "@app-vitals/agent-lib",
        changes: [
          {
            type: "breaking",
            subpath: "./http",
            name: "fetchJson",
            description: "Parameter 'opts' became required",
          },
          { type: "addition", subpath: ".", name: "extra", description: "x" },
          {
            type: "breaking",
            name: "Gone",
            description: "removed\nsee https://secret-host/x",
          },
        ],
      },
    ],
  });
  const mk = (
    files: string[],
    o: {
      exports?: "clean" | "breaking" | "failed";
      oasdiffStatus?: number;
      report?: string | null;
    } = {},
  ) => ({
    contractPaths: [
      "lib",
      "chat/openapi.json",
      "chat/prisma/migrations",
      "admin/src",
      "runtime",
    ],
    changedFiles: () => files,
    mergeBase: () => "mb",
    readSpec: () => "{}",
    oasdiff: () => ({ status: o.oasdiffStatus ?? 0 }),
    exportsClassifier: () => o.exports ?? "clean",
    readReport: () => (o.report === undefined ? null : o.report),
    makeClients: () => fakes({ pr: [] }),
  });

  test("verdictLine names the surface and verdict", () => {
    expect(verdictLine("exports", "breaking")).toBe(
      "breaking-change gate: verdict exports: breaking",
    );
  });

  test("each classified surface prints exactly one verdict line", async () => {
    const r = await run(
      env,
      mk(["lib/http.ts", "chat/openapi.json"], { oasdiffStatus: 1 }),
    );
    const out = r.messages.filter((m) => m.includes("verdict "));
    expect(out).toEqual([
      "breaking-change gate: verdict OpenAPI: breaking",
      "breaking-change gate: verdict exports: clean",
    ]);
  });

  test("breaking is distinguishable from failed", async () => {
    const b = await run(env, mk(["lib/http.ts"], { exports: "breaking" }));
    const f = await run(env, mk(["lib/http.ts"], { exports: "failed" }));
    expect(b.messages.join("\n")).toContain("verdict exports: breaking");
    expect(f.messages.join("\n")).toContain("verdict exports: failed");
    expect(f.messages.join("\n")).not.toContain("verdict exports: breaking");
    expect(f.messages.join("\n")).toContain("failing closed");
  });

  test("a clean run prints clean verdicts and passes", async () => {
    const r = await run(env, mk(["lib/http.ts"]));
    expect(r.code).toBe(0);
    expect(r.messages).toContain(verdictLine("exports", "clean"));
  });

  test("a breaking exports verdict lists every break with subpath, symbol, description", async () => {
    const r = await run(
      env,
      mk(["lib/http.ts"], { exports: "breaking", report: REPORT }),
    );
    const out = r.messages.join("\n");
    expect(out).toContain("2 breaking export change(s)");
    expect(out).toContain("./http fetchJson: Parameter 'opts' became required");
    expect(out).toContain(". Gone: removed see <url>");
    expect(out).not.toContain("extra");
    expect(out).not.toContain("secret-host");
  });

  test("an absent or malformed report prints a note instead of crashing", async () => {
    for (const report of [null, "{not json", "[]"]) {
      const r = await run(
        env,
        mk(["lib/http.ts"], { exports: "breaking", report }),
      );
      expect(r.messages.join("\n")).toContain("note:");
      expect(r.messages.join("\n")).toContain("verdict exports: breaking");
    }
    const throwing = mk(["lib/http.ts"], { exports: "breaking" });
    throwing.readReport = () => {
      throw new Error("disk");
    };
    expect((await run(env, throwing)).messages.join("\n")).toContain("note:");
  });

  test("unclassified files forcing pairing are listed by path", async () => {
    const r = await run(env, mk(["runtime/Dockerfile", "lib/http.ts"]));
    expect(r.code).toBe(1);
    const out = r.messages.join("\n");
    expect(out).toContain("1 unclassified file(s) force pairing:");
    expect(out).toContain("  runtime/Dockerfile");
    expect(out).not.toContain("  lib/http.ts");
    expect(out).toContain("no task is linked");
  });

  test("the missing-downstream line is unchanged and no repo name leaks", async () => {
    const r = await run(env, {
      ...mk(["lib/http.ts"], { exports: "breaking", report: REPORT }),
      makeClients: () => fakes({ pr: [{ id: "T-1", status: "done" } as Task] }),
    });
    const out = r.messages.join("\n");
    expect(out).toContain(
      "breaking-change gate: 2 downstream task(s) missing. Plan a task for each downstream consumer that depends on this PR's task @released.",
    );
    for (const name of SECRET_REPOS) expect(out).not.toContain(name);
  });

  describe("report parsing", () => {
    test("breaking, empty and malformed", () => {
      expect(parseBreakReport(REPORT)).toEqual({
        kind: "ok",
        breaks: [
          {
            subpath: "./http",
            symbol: "fetchJson",
            description: "Parameter 'opts' became required",
          },
          {
            subpath: ".",
            symbol: "Gone",
            description: "removed\nsee https://secret-host/x",
          },
        ],
      });
      expect(parseBreakReport('{"packages":[]}')).toEqual({
        kind: "ok",
        breaks: [],
      });
      expect(parseBreakReport("nope")).toEqual({ kind: "unreadable" });
      expect(parseBreakReport("{}")).toEqual({ kind: "unreadable" });
      expect(parseBreakReport(null)).toEqual({ kind: "absent" });
      expect(breakDetailLines({ kind: "ok", breaks: [] })[0]).toContain(
        "lists no breaking changes",
      );
    });
    test("long descriptions are bounded", () => {
      const lines = breakDetailLines({
        kind: "ok",
        breaks: [{ subpath: ".", symbol: "A", description: "x".repeat(5000) }],
      });
      expect((lines[1] ?? "").length).toBeLessThan(400);
    });
    test("unclassifiedLines is empty for no files", () => {
      expect(unclassifiedLines([])).toEqual([]);
    });
  });
});

describe("hasMajorMarker", () => {
  test("title with ! before the colon, with or without a scope", () => {
    expect(hasMajorMarker("feat!: drop endpoint", "")).toBe(true);
    expect(hasMajorMarker("feat(api)!: drop endpoint", "")).toBe(true);
    expect(hasMajorMarker("refactor(a-b)!: x", "")).toBe(true);
  });
  test("BREAKING CHANGE footer line in the body", () => {
    expect(hasMajorMarker("feat: x", "text\n\nBREAKING CHANGE: gone")).toBe(
      true,
    );
    expect(hasMajorMarker("feat: x", "BREAKING-CHANGE: gone")).toBe(true);
    expect(hasMajorMarker("feat: x", "a\r\nBREAKING CHANGE: gone")).toBe(true);
  });
  test("neither marker", () => {
    expect(hasMajorMarker("feat: x", "")).toBe(false);
    expect(hasMajorMarker("feat(api): x", "no marker")).toBe(false);
    expect(hasMajorMarker("feat: wow!", "")).toBe(false);
    expect(hasMajorMarker("!: x", "")).toBe(false);
  });
  test("footer must start a line and is case-sensitive", () => {
    expect(hasMajorMarker("feat: x", "see BREAKING CHANGE: gone")).toBe(false);
    expect(hasMajorMarker("feat: x", "breaking change: gone")).toBe(false);
  });
});

describe("major marker gate", () => {
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: REPO,
    PR_NUMBER: "7",
    PR_BASE_SHA: "basesha",
    PR_HEAD_SHA: "headsha",
    SHIPWRIGHT_TASK_STORE_URL: "https://ts",
    SHIPWRIGHT_TASK_STORE_TOKEN: "t",
    DOWNSTREAM_CONSUMERS_URL: "https://c",
  };
  const FILE = "chat/openapi.json";
  const deps = (status: number) => ({
    contractPaths: PATHS,
    changedFiles: () => [FILE],
    mergeBase: () => "mb",
    readSpec: () => SPEC(),
    oasdiff: () => ({ status }),
    makeClients: () => fakes({ pr: [{ id: "T-1" }], consumers: [] }),
  });
  test("breaking with a ! title passes", async () => {
    const r = await run({ ...env, PR_TITLE: "feat!: x", PR_BODY: "" }, deps(1));
    expect(r.code).toBe(0);
  });
  test("breaking with a scoped ! title passes", async () => {
    const r = await run(
      { ...env, PR_TITLE: "feat(api)!: x", PR_BODY: "" },
      deps(1),
    );
    expect(r.code).toBe(0);
  });
  test("breaking with a BREAKING CHANGE footer passes", async () => {
    const r = await run(
      { ...env, PR_TITLE: "feat: x", PR_BODY: "why\n\nBREAKING CHANGE: y" },
      deps(1),
    );
    expect(r.code).toBe(0);
  });
  test("breaking with neither marker fails naming the fix, no consumer names", async () => {
    const r = await run({ ...env, PR_TITLE: "feat: x", PR_BODY: "" }, deps(1));
    expect(r.code).toBe(1);
    const out = r.messages.join("\n");
    expect(out).toContain("feat!:");
    expect(out).toContain("BREAKING CHANGE:");
    noLeak(r.messages);
  });
  test("pairing messages are still emitted when the marker is missing", async () => {
    const r = await run(
      { ...env, PR_TITLE: "feat: x", PR_BODY: "" },
      { ...deps(1), makeClients: () => fakes({ pr: [] }) },
    );
    expect(r.code).toBe(1);
    const out = r.messages.join("\n");
    expect(out).toContain("no task is linked");
    expect(out).toContain("feat!:");
  });
  test("a present marker does not bypass failing pairing", async () => {
    const r = await run(
      { ...env, PR_TITLE: "feat!: x", PR_BODY: "" },
      { ...deps(1), makeClients: () => fakes({ pr: [] }) },
    );
    expect(r.code).toBe(1);
  });
  test("missing title or body fails closed when breaking", async () => {
    for (const e of [{ PR_BODY: "" }, { PR_TITLE: "feat!: x" }, {}] as Record<
      string,
      string
    >[]) {
      const r = await run({ ...env, ...e }, deps(1));
      expect(r.code).toBe(1);
      expect(r.messages.join("\n")).toContain("unavailable");
    }
  });
  test("clean PR is unaffected and needs no title or body", async () => {
    const r = await run(env, deps(0));
    expect(r.code).toBe(0);
  });
  test("unclassified paths need no marker", async () => {
    const r = await run(env, {
      ...deps(0),
      changedFiles: () => ["chat/prisma/migrations/migration_lock.toml"],
    });
    expect(r.code).toBe(0);
  });
});
