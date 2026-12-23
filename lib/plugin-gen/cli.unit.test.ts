/**
 * lib/plugin-gen/cli.unit.test.ts
 *
 * Unit tests for the plugin-gen command-line entry.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { registerTarget } from "./engine.ts";

registerTarget({
  name: "cli-alpha",
  tokens: { pluginRoot: "R", configDir: "C", command: (p, n) => `${p}/${n}` },
  mapPath: (p) => p,
  fragmentDir: "fragments/cli-alpha",
});

registerTarget({
  name: "cli-warn",
  tokens: { pluginRoot: "R", configDir: "C", command: (p, n) => `${p}/${n}` },
  mapPath: (p) => p,
  fragmentDir: "fragments/cli-warn",
  lint: () => [{ level: "warn", message: "heads up" }],
});

registerTarget({
  name: "cli-forbidden",
  tokens: { pluginRoot: "R", configDir: "C", command: (p, n) => `${p}/${n}` },
  mapPath: (p) => p,
  fragmentDir: "fragments/cli-forbidden",
  forbidden: { strings: ["BADWORD"] },
});

let root: string;
let lines: string[];
const io = {
  out: (l: string) => lines.push(`out:${l}`),
  err: (l: string) => lines.push(`err:${l}`),
};

beforeEach(() => {
  lines = [];
  root = mkdtempSync(join(tmpdir(), "plugin-gen-cli-"));
  mkdirSync(join(root, "src/demo"), { recursive: true });
  writeFileSync(join(root, "src/demo/a.md"), "{% config_dir %}");
  writeFileSync(
    join(root, "src/gen.json"),
    JSON.stringify({
      mappings: [{ src: "src/demo", out: "out", target: "cli-alpha" }],
    }),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const base = () => ["--root", root, "--manifest", "src/gen.json"];

describe("runCli", () => {
  test("check fails before generate and prints each problem", () => {
    expect(runCli(["check", ...base()], io)).toBe(1);
    expect(lines.join("\n")).toContain("err:out/a.md is missing");
  });

  test("generate then check passes", () => {
    expect(runCli(["generate", ...base()], io)).toBe(0);
    expect(lines).toContain("out:wrote out/a.md");
    lines = [];
    expect(runCli(["check", ...base()], io)).toBe(0);
  });

  test("an engine error exits 1 with its message", () => {
    writeFileSync(join(root, "src/demo/a.md"), "{% bad %}");
    expect(runCli(["generate", ...base()], io)).toBe(1);
    expect(lines.join("\n")).toContain("src/demo/a.md:1");
  });

  test("check prints each forbidden-string hit with file and line", () => {
    mkdirSync(join(root, "src/bad"), { recursive: true });
    writeFileSync(join(root, "src/bad/a.md"), "BADWORD here\n");
    writeFileSync(
      join(root, "src/forbidden.json"),
      JSON.stringify({
        mappings: [{ src: "src/bad", out: "out", target: "cli-forbidden" }],
      }),
    );
    const args = ["--root", root, "--manifest", "src/forbidden.json"];
    expect(runCli(["check", ...args], io)).toBe(1);
    expect(lines.join("\n")).toContain(
      'err:out/a.md:1: forbidden string "BADWORD"',
    );
  });

  test("lint warnings print to stderr in generate and check, exit 0", () => {
    writeFileSync(
      join(root, "src/warn.json"),
      JSON.stringify({
        mappings: [{ src: "src/demo", out: "out", target: "cli-warn" }],
      }),
    );
    const args = ["--root", root, "--manifest", "src/warn.json"];
    expect(runCli(["generate", ...args], io)).toBe(0);
    expect(lines).toContain("err:warning: src/demo/a.md: heads up");
    lines = [];
    expect(runCli(["check", ...args], io)).toBe(0);
    expect(lines).toContain("err:warning: src/demo/a.md: heads up");
  });

  test("an unknown subcommand prints usage and exits 2", () => {
    expect(runCli(["frob"], io)).toBe(2);
    expect(lines.join("\n")).toContain("usage:");
  });
});
