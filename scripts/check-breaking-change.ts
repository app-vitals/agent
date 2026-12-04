#!/usr/bin/env bun
/**
 * scripts/check-breaking-change.ts
 *
 * Breaking-change gate (runs in the required `gates` CI job). When a PR
 * touches a contract path declared in .shipwright/contract.json it requires
 * that the change was planned: the PR is linked to a task, and every
 * downstream repo the release conductor lists for this repo has a task that
 * depends on `<task id>@released`.
 *
 * Public repo: output only ever says HOW MANY downstream tasks are missing,
 * never which repos, and no URL or response body is ever printed.
 *
 * Env: GITHUB_EVENT_NAME, GITHUB_REPOSITORY, PR_NUMBER, PR_BASE_SHA,
 * PR_HEAD_SHA, SHIPWRIGHT_TASK_STORE_URL, SHIPWRIGHT_TASK_STORE_TOKEN,
 * DOWNSTREAM_CONSUMERS_URL, DOWNSTREAM_CONSUMERS_KEY (bearer key for the
 * conductor's /api/consumers; optional, sent when set). Fork PRs receive no secrets: when a contract path
 * changed they fail closed (a maintainer re-runs from a branch in this repo);
 * with no contract change they pass without needing any secret.
 *
 * Usage: bun scripts/check-breaking-change.ts [contractConfigPath]
 */

import { readFileSync } from "node:fs";

export type Task = {
  id: string;
  repo?: string;
  status?: string;
  dependencies?: string[];
};

export interface TaskStoreClient {
  tasksForPr(repo: string, prNumber: number): Promise<Task[]>;
  tasksForRepo(repo: string): Promise<Task[]>;
}
export interface ConsumersClient {
  downstreamRepos(upstream: string): Promise<string[]>;
}

export type Result = { ok: boolean; messages: string[] };

const GENERIC_LOOKUP_FAILURE =
  "breaking-change gate: a contract path changed but the downstream lookup is unavailable (missing configuration or lookup error). Failing closed. Fork PRs receive no secrets; a maintainer must re-run this from a branch in this repository.";

export function parseContractPaths(json: string): string[] {
  const parsed = JSON.parse(json) as { paths?: unknown };
  if (
    !Array.isArray(parsed.paths) ||
    parsed.paths.some((p) => typeof p !== "string")
  ) {
    throw new Error("contract config must have a string[] `paths`");
  }
  return parsed.paths as string[];
}

/** Changed files that equal a declared path or sit beneath a declared directory. */
export function matchContractFiles(files: string[], paths: string[]): string[] {
  const norm = paths.map((p) => p.replace(/\/+$/, ""));
  return files.filter((f) =>
    norm.some((p) => f === p || f.startsWith(`${p}/`)),
  );
}

export function parseDiffNames(output: string): string[] {
  return output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

export function dependsOnReleased(task: Task, ids: string[]): boolean {
  const deps = task.dependencies ?? [];
  return ids.some((id) => deps.includes(`${id}@released`));
}

export async function evaluate(opts: {
  repo: string;
  prNumber: number;
  taskStore: TaskStoreClient;
  consumers: ConsumersClient;
}): Promise<Result> {
  try {
    const linked = (
      await opts.taskStore.tasksForPr(opts.repo, opts.prNumber)
    ).filter((t) => t.status !== "cancelled");
    if (linked.length === 0) {
      return {
        ok: false,
        messages: [
          "breaking-change gate: this PR changes a contract path but no task is linked to it. Plan the change via the shipwright plan-session so a task is linked to this PR, with downstream tasks that depend on it @released.",
        ],
      };
    }
    const ids = linked.map((t) => t.id);
    const downstream = [
      ...new Set(await opts.consumers.downstreamRepos(opts.repo)),
    ];
    let missing = 0;
    for (const repo of downstream) {
      const tasks = await opts.taskStore.tasksForRepo(repo);
      if (
        !tasks.some(
          (t) => t.status !== "cancelled" && dependsOnReleased(t, ids),
        )
      ) {
        missing++;
      }
    }
    if (missing > 0) {
      return {
        ok: false,
        messages: [
          `breaking-change gate: ${missing} downstream task(s) missing. Plan a task for each downstream consumer that depends on this PR's task @released.`,
        ],
      };
    }
    return {
      ok: true,
      messages: [
        `breaking-change gate: contract change is covered (${downstream.length} downstream task(s) checked, 0 missing).`,
      ],
    };
  } catch {
    // Never echo the error: it may carry a URL or a response body.
    return { ok: false, messages: [GENERIC_LOOKUP_FAILURE] };
  }
}

async function getJson(url: string, token?: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`lookup failed (${res.status})`);
  return res.json();
}

export function createTaskStoreClient(
  baseUrl: string,
  token: string,
  get: (url: string, token?: string) => Promise<unknown> = getJson,
): TaskStoreClient {
  const base = baseUrl.replace(/\/+$/, "");
  const list = async (query: string): Promise<Task[]> => {
    const out: Task[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const q = cursor
        ? `${query}&cursor=${encodeURIComponent(cursor)}`
        : query;
      const body = (await get(`${base}/tasks?${q}`, token)) as {
        tasks?: Task[];
        nextCursor?: string | null;
      };
      out.push(...(body.tasks ?? []));
      if (!body.nextCursor) return out;
      cursor = body.nextCursor;
    }
    throw new Error("too many pages");
  };
  return {
    tasksForPr: async (repo, n) =>
      (await list(`pr=${n}&repo=${encodeURIComponent(repo)}`)).filter(
        (t) => !t.repo || t.repo === repo,
      ),
    tasksForRepo: (repo) => list(`repo=${encodeURIComponent(repo)}`),
  };
}

export function createConsumersClient(
  baseUrl: string,
  get: (url: string, token?: string) => Promise<unknown> = getJson,
  token?: string,
): ConsumersClient {
  const base = baseUrl.replace(/\/+$/, "");
  return {
    downstreamRepos: async (upstream) => {
      const body = (await get(
        `${base}/api/consumers?upstream=${encodeURIComponent(upstream)}`,
        token || undefined,
      )) as unknown;
      // Fail closed on contract drift: anything but an array (or an object
      // whose `consumers` is an array) must not resolve to "no consumers".
      const raw: unknown = Array.isArray(body)
        ? body
        : body && typeof body === "object"
          ? (body as { consumers?: unknown }).consumers
          : undefined;
      if (!Array.isArray(raw)) throw new Error("unexpected consumers shape");
      return raw.map((c) => {
        const r =
          typeof c === "string"
            ? c
            : c && typeof c === "object"
              ? (c as { repo?: unknown }).repo
              : undefined;
        if (typeof r !== "string" || r.length === 0) {
          throw new Error("unexpected consumer entry");
        }
        return r;
      });
    },
  };
}

export async function run(
  env: Record<string, string | undefined>,
  deps: {
    changedFiles: (base: string, head: string) => string[];
    contractPaths: string[];
    makeClients?: (e: Record<string, string | undefined>) => {
      taskStore: TaskStoreClient;
      consumers: ConsumersClient;
    };
  },
): Promise<{ code: number; messages: string[] }> {
  if (env.GITHUB_EVENT_NAME !== "pull_request") {
    return {
      code: 0,
      messages: ["breaking-change gate: not a pull request; skipped."],
    };
  }
  const base = env.PR_BASE_SHA;
  const head = env.PR_HEAD_SHA;
  if (!base || !head) {
    return {
      code: 1,
      messages: [
        "breaking-change gate: base/head SHA missing; failing closed.",
      ],
    };
  }
  let touched: string[];
  try {
    touched = matchContractFiles(
      deps.changedFiles(base, head),
      deps.contractPaths,
    );
  } catch {
    return {
      code: 1,
      messages: [
        "breaking-change gate: could not compute the diff; failing closed.",
      ],
    };
  }
  if (touched.length === 0) {
    return {
      code: 0,
      messages: [
        "breaking-change gate: no contract paths changed; unaffected.",
      ],
    };
  }
  const prNumber = Number(env.PR_NUMBER);
  const {
    SHIPWRIGHT_TASK_STORE_URL: tsUrl,
    SHIPWRIGHT_TASK_STORE_TOKEN: tsToken,
    DOWNSTREAM_CONSUMERS_URL: cUrl,
    DOWNSTREAM_CONSUMERS_KEY: cKey,
    GITHUB_REPOSITORY: repo,
  } = env;
  if (
    !tsUrl ||
    !tsToken ||
    !cUrl ||
    !repo ||
    !Number.isInteger(prNumber) ||
    prNumber <= 0
  ) {
    return { code: 1, messages: [GENERIC_LOOKUP_FAILURE] };
  }
  const clients = deps.makeClients?.(env) ?? {
    taskStore: createTaskStoreClient(tsUrl, tsToken),
    consumers: createConsumersClient(cUrl, getJson, cKey),
  };
  const result = await evaluate({ repo, prNumber, ...clients });
  return {
    code: result.ok ? 0 : 1,
    messages: [
      `${touched.length} contract file(s) changed.`,
      ...result.messages,
    ],
  };
}

if (import.meta.main) {
  const { spawnSync } = await import("node:child_process");
  const configPath = process.argv[2] ?? ".shipwright/contract.json";
  const { code, messages } = await run(process.env, {
    contractPaths: parseContractPaths(readFileSync(configPath, "utf8")),
    changedFiles: (base, head) => {
      const r = spawnSync("git", ["diff", "--name-only", `${base}...${head}`], {
        encoding: "utf8",
      });
      if (r.status !== 0) throw new Error("git diff failed");
      return parseDiffNames(r.stdout);
    },
  });
  for (const m of messages) console.log(m);
  process.exit(code);
}
