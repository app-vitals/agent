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
 * OpenAPI specs (OPENAPI_SPECS) are classified with `oasdiff breaking
 * --fail-on ERR` against the merge-base copy: a clean result needs no
 * pairing, a breaking result applies the pairing rule, and any classifier
 * failure (missing binary, spawn error, unexpected exit) fails closed. Paths
 * with no classifier (Prisma, others) keep the touch => pairing rule.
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

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Classification,
  classifyExportedTs,
  isExportedSurfaceInput,
  isIgnorableUnderExportDirs,
  realExportsDeps,
} from "./check-breaking-change-exports.ts";

export type { Classification };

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

/** Contract paths that have an oasdiff classifier. */
export const OPENAPI_SPECS = [
  "admin/openapi.json",
  "admin/openapi.platform.json",
  "chat/openapi.json",
];

export type OasdiffOutcome = {
  status: number | null;
  /** True when the binary could not be spawned. */
  error?: boolean;
};

/** With --fail-on ERR: exit 0 = clean, exit 1 = breaking, anything else = failure. */
export function interpretOasdiff(o: OasdiffOutcome): Classification {
  if (o.error) return "failed";
  if (o.status === 0) return "clean";
  if (o.status === 1) return "breaking";
  return "failed";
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

function classifyOpenApi(
  specs: string[],
  base: string,
  head: string,
  deps: {
    mergeBase?: (base: string, head: string) => string;
    readSpec?: (rev: string, path: string) => string | null;
    oasdiff?: (baseSpec: string, headSpec: string) => OasdiffOutcome;
  },
): Classification {
  const { mergeBase, readSpec, oasdiff } = deps;
  if (!mergeBase || !readSpec || !oasdiff) return "failed";
  try {
    const mb = mergeBase(base, head);
    let breaking = false;
    for (const path of specs) {
      const before = readSpec(mb, path);
      if (before === null) continue; // new spec: nothing to break
      const after = readSpec(head, path);
      if (after === null) {
        breaking = true; // spec removed
        continue;
      }
      const c = interpretOasdiff(oasdiff(before, after));
      if (c === "failed") return "failed";
      if (c === "breaking") breaking = true;
    }
    return breaking ? "breaking" : "clean";
  } catch {
    return "failed";
  }
}

function classifyExportsTs(
  base: string,
  head: string,
  deps: {
    mergeBase?: (base: string, head: string) => string;
    exportsClassifier?: (mergeBase: string, head: string) => Classification;
  },
): Classification {
  if (!deps.mergeBase || !deps.exportsClassifier) return "failed";
  try {
    return deps.exportsClassifier(deps.mergeBase(base, head), head);
  } catch {
    return "failed";
  }
}

export async function run(
  env: Record<string, string | undefined>,
  deps: {
    changedFiles: (base: string, head: string) => string[];
    contractPaths: string[];
    /** Merge base of base and head (not the base branch tip). */
    mergeBase?: (base: string, head: string) => string;
    /** File content at a revision, or null when absent there. */
    readSpec?: (rev: string, path: string) => string | null;
    /** Runs `oasdiff breaking <base> <head> --fail-on ERR` on the two contents. */
    oasdiff?: (baseSpec: string, headSpec: string) => OasdiffOutcome;
    /**
     * Classifies the exported TypeScript surface of lib, runtime and admin
     * between the merge base and head (declaration emit + break-check).
     */
    exportsClassifier?: (mergeBase: string, head: string) => Classification;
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
    // Tests, fixtures and assets beneath the exported-source dirs are not part
    // of the exported surface, so they are not contract changes.
    touched = matchContractFiles(
      deps.changedFiles(base, head),
      deps.contractPaths,
    ).filter((f) => !isIgnorableUnderExportDirs(f));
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
  const specs = touched.filter((f) => OPENAPI_SPECS.includes(f));
  const tsInputs = touched.filter(isExportedSurfaceInput);
  const unclassified = touched.filter(
    (f) => !OPENAPI_SPECS.includes(f) && !isExportedSurfaceInput(f),
  );
  if (unclassified.length === 0) {
    const verdicts: Classification[] = [];
    const clean: string[] = [];
    if (specs.length > 0) {
      const v = classifyOpenApi(specs, base, head, deps);
      if (v === "failed") {
        return {
          code: 1,
          messages: [
            "breaking-change gate: could not classify the OpenAPI change (classifier unavailable or errored); failing closed.",
          ],
        };
      }
      verdicts.push(v);
      clean.push(
        "breaking-change gate: OpenAPI change is non-breaking; no pairing needed.",
      );
    }
    if (tsInputs.length > 0) {
      const v = classifyExportsTs(base, head, deps);
      if (v === "failed") {
        return {
          code: 1,
          messages: [
            "breaking-change gate: could not classify the exported TypeScript surface (declaration emit or break-check unavailable or errored); failing closed.",
          ],
        };
      }
      verdicts.push(v);
      clean.push(
        "breaking-change gate: exported TypeScript surface change is non-breaking; no pairing needed.",
      );
    }
    if (verdicts.every((v) => v === "clean")) {
      return {
        code: 0,
        messages: [`${touched.length} contract file(s) changed.`, ...clean],
      };
    }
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
  const exportsDeps = await realExportsDeps(process.cwd(), process.env);
  const configPath = process.argv[2] ?? ".shipwright/contract.json";
  const { code, messages } = await run(process.env, {
    contractPaths: parseContractPaths(readFileSync(configPath, "utf8")),
    mergeBase: (base, head) => {
      const r = spawnSync("git", ["merge-base", base, head], {
        encoding: "utf8",
      });
      if (r.status !== 0) throw new Error("git merge-base failed");
      return r.stdout.trim();
    },
    readSpec: (rev, path) => {
      const r = spawnSync("git", ["show", `${rev}:${path}`], {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      });
      if (r.status === 0) return r.stdout;
      const exists = spawnSync("git", ["cat-file", "-e", `${rev}:${path}`]);
      if (exists.status !== 0) return null; // absent at that revision
      throw new Error("git show failed");
    },
    exportsClassifier: (mb, head) =>
      classifyExportedTs(mb, head, {
        ...exportsDeps,
        checkAll: process.env.BREAK_CHECK_ALL === "1",
      }),
    oasdiff: (baseSpec, headSpec) => {
      const dir = mkdtempSync(join(tmpdir(), "oasdiff-"));
      try {
        const a = join(dir, "base.json");
        const b = join(dir, "head.json");
        writeFileSync(a, baseSpec);
        writeFileSync(b, headSpec);
        const r = spawnSync("oasdiff", ["breaking", a, b, "--fail-on", "ERR"], {
          stdio: "ignore",
        });
        return { status: r.signal ? null : r.status, error: !!r.error };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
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
