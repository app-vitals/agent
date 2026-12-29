/**
 * Runs the "Semgrep SAST scan" step's `run:` block from ci.yml in a scratch
 * merge-commit repo, with a stub `semgrep` under
 * `$RUNNER_TEMP/semgrep-venv/bin` that writes fixture reports. Proves the gate
 * exits 1 on a high-severity finding a PR adds and 0 otherwise, so a wrong jq
 * field or a dropped `exit 1` fails here. Spawns bash, git, jq and bun, so it
 * lives in the integration layer.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");
const raw = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const wf = Bun.YAML.parse(raw) as any;
const RUN: string = wf.jobs.gates.steps.find(
  (s: { name?: string }) => s.name === "Semgrep SAST scan",
).run;

// Writes the SARIF or JSON report the step asks for, from fixture files, and
// logs its arguments one scan per line.
const STUB = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$STUB_DIR/calls.log"
for arg in "$@"; do
  case "$arg" in
    --sarif-output=*) cp "$STUB_DIR/sarif.json" "\${arg#--sarif-output=}" ;;
    --json-output=*) cp "$STUB_DIR/new.json" "\${arg#--json-output=}" ;;
  esac
done
`;

const EMPTY_SARIF = { runs: [{ results: [] }] };

let work: string;
let repo: string;
let baseSha: string;
let prHeadSha: string;

function git(args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd: repo,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: work,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
  return r.stdout.toString().trim();
}

interface Run {
  code: number | null;
  out: string;
  calls: string[];
}

function runStep(opts: {
  newResults?: unknown[];
  sarif?: unknown;
  prHeadSha?: string;
}): Run {
  const runnerTemp = mkdtempSync(join(work, "runner-"));
  const stubDir = join(runnerTemp, "semgrep-venv", "bin");
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(stubDir, "semgrep"), STUB);
  chmodSync(join(stubDir, "semgrep"), 0o755);
  writeFileSync(
    join(stubDir, "sarif.json"),
    JSON.stringify(opts.sarif ?? EMPTY_SARIF),
  );
  writeFileSync(
    join(stubDir, "new.json"),
    JSON.stringify({ results: opts.newResults ?? [], errors: [] }),
  );
  // The shell GitHub Actions uses for `run:` on Linux.
  const r = Bun.spawnSync(
    ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", RUN],
    {
      cwd: repo,
      env: {
        PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
        HOME: work,
        RUNNER_TEMP: runnerTemp,
        STUB_DIR: stubDir,
        PR_HEAD_SHA: opts.prHeadSha ?? "",
      },
    },
  );
  const log = join(stubDir, "calls.log");
  return {
    code: r.exitCode,
    out: `${r.stdout.toString()}\n${r.stderr.toString()}`,
    calls: existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
      : [],
  };
}

const finding = (severity: string, line = 3) => ({
  check_id: "fixture.rules.demo",
  path: "app.ts",
  start: { line, col: 1 },
  end: { line, col: 2 },
  extra: { severity, message: "demo" },
});

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "semgrep-gate-"));
  repo = join(work, "repo");
  mkdirSync(repo);
  git(["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "app.ts"), "export const a = 1;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  git(["checkout", "-q", "-b", "pr"]);
  writeFileSync(
    join(repo, "app.ts"),
    "export const a = 1;\nexport const b = 2;\n",
  );
  git(["commit", "-q", "-am", "pr change"]);
  prHeadSha = git(["rev-parse", "HEAD"]);
  git(["checkout", "-q", "main"]);
  writeFileSync(join(repo, "other.ts"), "export const c = 3;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "main moves on"]);
  baseSha = git(["rev-parse", "HEAD"]);
  // The PR merge commit actions/checkout checks out: HEAD^1 base, HEAD^2 head.
  git(["merge", "-q", "--no-ff", "--no-edit", "pr"]);
  // The step runs `bun scripts/check-semgrep-ignores.ts` relative to the repo.
  mkdirSync(join(repo, "scripts"));
  copyFileSync(
    join(root, "scripts/check-semgrep-ignores.ts"),
    join(repo, "scripts/check-semgrep-ignores.ts"),
  );
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("Semgrep SAST scan step (behaviour)", () => {
  test("fails a PR that adds an ERROR finding and lists it", () => {
    const r = runStep({ prHeadSha, newResults: [finding("ERROR", 2)] });
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "::error::this pull request adds high-severity Semgrep findings",
    );
    expect(r.out).toContain("app.ts:2 fixture.rules.demo");
  });

  for (const severity of ["HIGH", "CRITICAL"]) {
    test(`fails a PR that adds a ${severity} finding`, () => {
      const r = runStep({ prHeadSha, newResults: [finding(severity)] });
      expect(r.code).toBe(1);
      expect(r.out).toContain("adds high-severity Semgrep findings");
    });
  }

  test("passes a PR whose new findings are WARNING or INFO only", () => {
    const r = runStep({
      prHeadSha,
      newResults: [finding("WARNING"), finding("INFO", 4)],
    });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("high-severity");
  });

  test("passes a PR with no new findings", () => {
    const r = runStep({ prHeadSha, newResults: [] });
    expect(r.code).toBe(0);
  });

  test("diffs the PR scan against the merge commit's first parent", () => {
    const r = runStep({ prHeadSha });
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(2);
    expect(r.calls[0]).toContain("--sarif-output=");
    expect(r.calls[0]).not.toContain("--baseline-commit");
    expect(r.calls[1]).toContain(`--baseline-commit ${baseSha}`);
    expect(r.calls[1]).toContain("--json-output=");
  });

  test("does not gate a push, even with an ERROR finding available", () => {
    const r = runStep({ newResults: [finding("ERROR")] });
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).not.toContain("--baseline-commit");
  });

  test("fails when the checkout is not the PR merge commit", () => {
    const r = runStep({ prHeadSha: baseSha, newResults: [] });
    expect(r.code).toBe(1);
    expect(r.out).toContain("expected the checkout to be the PR merge commit");
    expect(r.calls).toHaveLength(1);
  });

  test("fails a push on an ignore comment without a rule id and reason", () => {
    writeFileSync(
      join(repo, "ignored.ts"),
      "// nosemgrep\nexport const d = 4;\n",
    );
    const sarif = {
      runs: [
        {
          results: [
            {
              ruleId: "fixture.rules.demo",
              suppressions: [{ kind: "inSource" }],
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: "ignored.ts" },
                    region: { startLine: 2, endLine: 2 },
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const r = runStep({ sarif });
    expect(r.code).toBe(1);
    expect(r.out).toContain("Semgrep ignore comments need a rule id");
  });
});
