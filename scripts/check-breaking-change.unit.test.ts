import { describe, expect, test } from "bun:test";
import {
  type ConsumersClient,
  createConsumersClient,
  createTaskStoreClient,
  evaluate,
  interpretOasdiff,
  matchContractFiles,
  parseContractPaths,
  parseDiffNames,
  run,
  type Task,
  type TaskStoreClient,
} from "./check-breaking-change.ts";

const REPO = "acme/upstream";
const SECRET_REPOS = ["acme/secret-consumer", "acme/other-consumer"];
const PATHS = [
  "admin/prisma/schema",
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
    const r = await run(base, deps(["admin/prisma/schema/x.prisma"]));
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
      ...deps(["admin/prisma/schema/x.prisma"]),
      makeClients: () => fakes({ pr: [{ id: "T-1" }] }),
    });
    expect(bad.code).toBe(1);
    noLeak(bad.messages);
    const good = await run(env, {
      ...deps(["admin/prisma/schema/x.prisma"]),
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
    const { deps } = mk(["chat/openapi.json", "admin/prisma/schema/x.prisma"], {
      specs: {
        "mb:chat/openapi.json": SPEC(),
        "headsha:chat/openapi.json": SPEC(),
      },
      oasdiff: () => {
        ran = true;
        return { status: 0 };
      },
      makeClients: () => fakes({ pr: [] }),
    });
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
  test("tests, fixtures and non-TS files under the exported dirs are unaffected and never classified", async () => {
    const { deps, calls } = mk([
      "lib/http.unit.test.ts",
      "runtime/Dockerfile",
      "runtime/fixtures/a.fixtures.ts",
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
