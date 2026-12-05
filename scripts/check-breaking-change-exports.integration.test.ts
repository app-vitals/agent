/**
 * Real tools end to end: git archive, the repo's tsc, and the pinned
 * break-check, against a tiny throwaway repo with lib/runtime/admin packages.
 * Needs network (npx fetches the pinned break-check unless cached) and Node
 * >= 22.13; skipped where Node is older.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  classifyExportedTs,
  realExportsDeps,
} from "./check-breaking-change-exports.ts";

const nodeVersion = spawnSync("node", ["--version"], { encoding: "utf8" })
  .stdout.trim()
  .replace(/^v/, "")
  .split(".")
  .map(Number);
const nodeOk =
  (nodeVersion[0] ?? 0) > 22 ||
  ((nodeVersion[0] ?? 0) === 22 && (nodeVersion[1] ?? 0) >= 13);
const repoNodeModules = join(import.meta.dir, "..", "node_modules");

let repo = "";
const git = (...args: string[]) => {
  const r = spawnSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: repo, encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const write = (rel: string, content: string) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
};
const commit = (msg: string) => {
  git("add", "-A");
  git("commit", "-q", "-m", msg);
  return git("rev-parse", "HEAD");
};

let base = "";
let breaking = "";
let additive = "";
let newFile = "";
let removed = "";

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "bc-int-"));
  symlinkSync(repoNodeModules, join(repo, "node_modules"));
  git("init", "-q");
  for (const [dir, src] of [
    ["lib", "a.ts"],
    ["runtime", "r.ts"],
    ["admin", "src/m.ts"],
  ] as const) {
    write(
      `${dir}/package.json`,
      JSON.stringify({
        name: `@app-vitals/agent-${dir}`,
        version: "0.1.0",
        type: "module",
        exports: {
          [`./${src.replace(/^src\//, "").replace(".ts", "")}`]: `./${src}`,
        },
      }),
    );
  }
  write(
    "lib/a.ts",
    "export interface Opts {\n  name: string;\n}\nexport function greet(o: Opts): string {\n  return o.name;\n}\n",
  );
  write("runtime/r.ts", "export const runtimeValue = 1;\n");
  write("admin/src/m.ts", "export const adminValue = 1;\n");
  base = commit("base");

  write(
    "lib/a.ts",
    "export interface Opts {\n  name: string;\n}\nexport function greet(o: Opts, loud: boolean): string {\n  return loud ? o.name.toUpperCase() : o.name;\n}\n",
  );
  breaking = commit("required parameter");

  git("checkout", "-q", base);
  write(
    "lib/a.ts",
    'export interface Opts {\n  name: string;\n  title?: string;\n}\nexport function greet(o: Opts): string {\n  return o.name;\n}\nexport function farewell(): string {\n  return "bye";\n}\n',
  );
  additive = commit("additive");

  // Only a new subpath (new file) in a package with no other change: the base
  // side has nothing to snapshot for that package.
  git("checkout", "-q", base);
  write("runtime/n.ts", "export const newValue = 1;\n");
  write(
    "runtime/package.json",
    JSON.stringify({
      name: "@app-vitals/agent-runtime",
      version: "0.1.0",
      type: "module",
      exports: { "./r": "./r.ts", "./n": "./n.ts" },
    }),
  );
  newFile = commit("new file");

  git("checkout", "-q", base);
  write(
    "runtime/package.json",
    JSON.stringify({
      name: "@app-vitals/agent-runtime",
      version: "0.1.0",
      type: "module",
      exports: {},
    }),
  );
  removed = commit("removed subpath");
});

afterAll(() => {
  if (repo) rmSync(repo, { recursive: true, force: true });
});

const classify = async (head: string) =>
  classifyExportedTs(base, head, {
    ...(await realExportsDeps(repo, {
      ...process.env,
      // Prove the child never sees a key: this one must be scrubbed.
      ANTHROPIC_API_KEY: "must-not-reach-the-child",
    })),
  });

describe.skipIf(!nodeOk)(
  "exported TS classification with the real tools",
  () => {
    test("an added required parameter is breaking", async () => {
      expect(await classify(breaking)).toBe("breaking");
    }, 240_000);

    test("a new export and a new optional member are clean", async () => {
      expect(await classify(additive)).toBe("clean");
    }, 240_000);

    test("a PR that only adds a new file and subpath is clean", async () => {
      expect(await classify(newFile)).toBe("clean");
    }, 240_000);

    test("a removed subpath is breaking", async () => {
      expect(await classify(removed)).toBe("breaking");
    }, 240_000);

    test("no change is clean", async () => {
      expect(await classify(base)).toBe("clean");
    }, 240_000);
  },
);
