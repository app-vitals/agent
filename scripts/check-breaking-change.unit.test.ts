import { describe, expect, test } from "bun:test";
import {
  type ConsumersClient,
  createConsumersClient,
  createTaskStoreClient,
  evaluate,
  matchContractFiles,
  parseContractPaths,
  parseDiffNames,
  run,
  type Task,
  type TaskStoreClient,
} from "./check-breaking-change.ts";

const REPO = "acme/upstream";
const SECRET_REPOS = ["acme/secret-consumer", "acme/other-consumer"];
const PATHS = ["admin/prisma/schema", "admin/openapi.platform.json"];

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
    const r = await run(base, deps(["admin/openapi.platform.json"]));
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
