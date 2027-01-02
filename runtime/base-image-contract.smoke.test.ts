/**
 * Base-image contract guard (ARD-2.1).
 *
 * Downstream images build FROM the shipwright-agent image and
 * COPY a marketplace to the /opt/shipwright/marketplaces/ convention root. This
 * test builds such a derived image the same way and asserts the contract:
 *   - a marketplace at the convention root registers at boot via installPlugins()
 *   - /app/runtime/entrypoint-main.ts exists and runs under `bun run`
 *   - /app/scripts/bin/git is executable, ahead of the real git on PATH; there is no gh wrapper
 *
 *   - the base image ships the everyday tools agents expect (python3 with pip,
 *     venv and uv; pnpm; yarn; ripgrep; yq; wget; zip; procps; file; bc; xxd;
 *     psql; redis-cli) and none of the admin package's database stack
 *
 * Needs a Docker daemon and an already-built base image, so it is image-level
 * smoke and opt-in: set SHIPWRIGHT_CONTRACT_BASE_IMAGE (CI sets it to the image
 * built by the `agent docker build` job). Skipped otherwise.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE_IMAGE = process.env.SHIPWRIGHT_CONTRACT_BASE_IMAGE;
const CONVENTION_ROOT = "/opt/shipwright/marketplaces";
const MARKETPLACE_NAME = "contract-test";
const DERIVED_TAG = `shipwright-agent-contract:${process.pid}`;

function docker(args: string[]) {
  const proc = Bun.spawnSync(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe.skipIf(!BASE_IMAGE)("agent base-image contract", () => {
  let contextDir: string;

  beforeAll(() => {
    contextDir = mkdtempSync(join(tmpdir(), "base-image-contract-"));
    const marketplaceDir = join(contextDir, "marketplace", ".claude-plugin");
    mkdirSync(marketplaceDir, { recursive: true });
    writeFileSync(
      join(marketplaceDir, "marketplace.json"),
      JSON.stringify({
        name: MARKETPLACE_NAME,
        owner: { name: "contract-test" },
        plugins: [],
      }),
    );
    writeFileSync(
      join(contextDir, "Dockerfile"),
      [
        `FROM ${BASE_IMAGE}`,
        "USER root",
        `COPY marketplace ${CONVENTION_ROOT}/${MARKETPLACE_NAME}/`,
        "USER 1000",
        "",
      ].join("\n"),
    );
    const build = docker(["build", "-t", DERIVED_TAG, contextDir]);
    expect(build.exitCode, build.stderr).toBe(0);
  }, 300_000);

  afterAll(() => {
    docker(["rmi", "-f", DERIVED_TAG]);
    if (contextDir) rmSync(contextDir, { recursive: true, force: true });
  });

  test("installPlugins() registers a marketplace baked at the convention root", () => {
    // Recording exec: asserts what installPlugins() asks `claude` to do without
    // needing network access or a logged-in CLI inside the container.
    const script = `
      import { installPlugins } from "/app/runtime/setup.ts";
      const calls = [];
      const exec = async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { stdout: "", exitCode: 0 };
      };
      await installPlugins(exec, "/tmp", [], undefined, "/nonexistent/installed_plugins.json");
      console.log("CALLS:" + JSON.stringify(calls));
    `;
    const run = docker([
      "run",
      "--rm",
      "--entrypoint",
      "bun",
      DERIVED_TAG,
      "-e",
      script,
    ]);
    expect(run.exitCode, run.stderr).toBe(0);

    const line = run.stdout.split("\n").find((l) => l.startsWith("CALLS:"));
    expect(line, run.stdout).toBeDefined();
    const calls: string[][] = JSON.parse(
      (line as string).slice("CALLS:".length),
    );
    const adds = calls
      .filter(
        (c) => c.slice(0, 4).join(" ") === "claude plugin marketplace add",
      )
      .map((c) => c[4]);

    expect(adds).toContain(`${CONVENTION_ROOT}/${MARKETPLACE_NAME}`);
  }, 60_000);

  test("installPlugins() registers the baked directory with `codex plugin marketplace add` under the Codex runtime", () => {
    // Recording exec again: the Codex manager's discovery looks for
    // .agents/plugins/marketplace.json, which the image bakes beside the
    // Claude manifest. No codex login or network needed.
    const script = `
      import { installPlugins } from "/app/runtime/setup.ts";
      const calls = [];
      const exec = async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { stdout: "", exitCode: 0 };
      };
      await installPlugins(exec, "/tmp", [], undefined, "/nonexistent/installed_plugins.json", undefined, undefined, { ...process.env, SHIPWRIGHT_AGENT_RUNTIME: "codex" });
      console.log("CALLS:" + JSON.stringify(calls));
    `;
    const run = docker([
      "run",
      "--rm",
      "--entrypoint",
      "bun",
      DERIVED_TAG,
      "-e",
      script,
    ]);
    expect(run.exitCode, run.stderr).toBe(0);
    const line = run.stdout.split("\n").find((l) => l.startsWith("CALLS:"));
    expect(line, run.stdout).toBeDefined();
    const calls: string[][] = JSON.parse(
      (line as string).slice("CALLS:".length),
    );
    const adds = calls
      .filter((c) => c.slice(0, 4).join(" ") === "codex plugin marketplace add")
      .map((c) => c[4]);
    expect(adds).toContain(`${CONVENTION_ROOT}/app-vitals-agent`);
  }, 60_000);

  test("image bakes both marketplace manifests and both plugin manifests", () => {
    const base = `${CONVENTION_ROOT}/app-vitals-agent`;
    const run = docker([
      "run",
      "--rm",
      "--entrypoint",
      "bash",
      DERIVED_TAG,
      "-c",
      `test -f ${base}/.claude-plugin/marketplace.json && test -f ${base}/.agents/plugins/marketplace.json && test -f ${base}/plugins/agent-platform/.claude-plugin/plugin.json && test -f ${base}/plugins/agent-platform/.codex-plugin/plugin.json`,
    ]);
    expect(run.exitCode, run.stderr).toBe(0);
  }, 60_000);

  test("image bakes the app-vitals-agent marketplace and agent-platform plugin manifests", () => {
    const base = `${CONVENTION_ROOT}/app-vitals-agent`;
    const run = docker([
      "run",
      "--rm",
      "--entrypoint",
      "bash",
      DERIVED_TAG,
      "-c",
      `cat ${base}/.claude-plugin/marketplace.json && echo ::SPLIT:: && cat ${base}/plugins/agent-platform/.claude-plugin/plugin.json && test ! -e ${base}/plugins/agent-platform/scripts/slack-say.ts && test -f ${base}/plugins/agent-platform/skills/slack-say/SKILL.md`,
    ]);
    expect(run.exitCode, run.stderr).toBe(0);
    const [marketplaceJson, pluginJson] = run.stdout.split("::SPLIT::");
    const marketplace = JSON.parse(marketplaceJson as string);
    const plugin = JSON.parse(pluginJson as string);
    expect(marketplace.name).toBe("app-vitals-agent");
    expect(marketplace.plugins.map((p: { name: string }) => p.name)).toContain(
      plugin.name,
    );
  }, 60_000);

  test("image ships the base tools (python3 pip/venv/uv, pnpm, yarn, ripgrep, yq, wget, zip, procps, file, bc, xxd, psql, redis-cli, gitleaks, betterleaks)", () => {
    const checks = [
      "python3 --version",
      "python3 -m pip --version",
      "python3 -m venv --help",
      "uv --version",
      "pnpm --version",
      "yarn --version",
      "rg --version",
      "yq --version",
      "wget --version",
      "zip --version",
      "ps --version",
      "pgrep --version",
      "file --version",
      "bc --version",
      "xxd -v",
      "psql --version",
      "redis-cli --version",
      "gitleaks version",
      "betterleaks version",
      "claude --version",
      "codex --version",
    ];
    for (const check of checks) {
      const run = docker([
        "run",
        "--rm",
        "--entrypoint",
        "bash",
        DERIVED_TAG,
        "-c",
        check,
      ]);
      expect(run.exitCode, `${check}: ${run.stderr}`).toBe(0);
    }
  }, 120_000);

  test("image does not ship the admin package's database stack", () => {
    const run = docker([
      "run",
      "--rm",
      "--entrypoint",
      "bash",
      DERIVED_TAG,
      "-c",
      "! ls /app/node_modules/.bun | grep -E '^(prisma@|@prisma\\+)'",
    ]);
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
  }, 60_000);

  test("entrypoint-main.ts exists and runs under `bun run`", () => {
    // No agent id/url/key: runEntrypoint() reports the missing vars and exits 1.
    // A missing file or broken import graph fails differently ("Module not
    // found"), so the message proves the entrypoint actually executed.
    const run = docker([
      "run",
      "--rm",
      "--entrypoint",
      "bun",
      "-e",
      "SHIPWRIGHT_AGENT_ID=",
      "-e",
      "SHIPWRIGHT_API_URL=",
      "-e",
      "SHIPWRIGHT_AGENT_API_KEY=",
      DERIVED_TAG,
      "run",
      "/app/runtime/entrypoint-main.ts",
    ]);
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain("SHIPWRIGHT_AGENT_ID");
  }, 60_000);

  test("scripts/bin holds the executable git wrapper ahead of the real git on PATH, and gh is the real one", () => {
    const run = docker([
      "run",
      "--rm",
      "--entrypoint",
      "bash",
      DERIVED_TAG,
      "-c",
      "test -x /app/scripts/bin/git && test ! -e /app/scripts/bin/gh && command -v gh git",
    ]);
    expect(run.exitCode, run.stderr).toBe(0);
    const [gh, git] = run.stdout.trim().split("\n");
    expect(gh).not.toContain("/app/scripts/bin/");
    expect(git).toBe("/app/scripts/bin/git");
  }, 60_000);

  test("piper binary runs on the image's architecture", () => {
    const run = docker([
      "run",
      "--rm",
      "--entrypoint",
      "bash",
      DERIVED_TAG,
      "-c",
      "piper --help",
    ]);
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
  }, 60_000);

  test("runtime image ships no devDependency-only packages and keeps the Prisma client", () => {
    const run = docker([
      "run",
      "--rm",
      "--entrypoint",
      "bash",
      DERIVED_TAG,
      "-c",
      'test -d /app/admin/prisma/client && test -z "$(find /app/node_modules/.bun -maxdepth 1 \\( -name "handlebars@*" -o -name "typescript@*" -o -name "@typescript+*" -o -name "semantic-release@*" -o -name "@biomejs+*" -o -name "npm@*" \\))"',
    ]);
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
  }, 60_000);
});

// Static guard (no Docker needed): the runtime stage must take node_modules
// from the production-only stage, never the build stage's full install.
describe("runtime Dockerfile", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8");

  test("copies node_modules from the production-only stage", () => {
    expect(dockerfile).toMatch(
      /^COPY --from=prod-deps\b.*\/app\/node_modules \.\/node_modules$/m,
    );
    expect(dockerfile).not.toMatch(
      /^COPY --from=build\b.*\/app\/node_modules\b/m,
    );
    expect(dockerfile).toMatch(/^FROM base AS prod-deps$/m);
    expect(dockerfile).toMatch(/bun install --frozen-lockfile --production/);
  });
});

describe("runtime Dockerfile CLI pins", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8");

  test("pins and asserts both the Claude and Codex CLI versions", () => {
    expect(dockerfile).toMatch(/^ARG CLAUDE_CODE_VERSION=\S+$/m);
    expect(dockerfile).toMatch(/^ARG CODEX_VERSION=\S+$/m);
    expect(dockerfile).toMatch(/@openai\/codex@\$\{CODEX_VERSION\}/);
    expect(dockerfile).toMatch(/codex --version reported/);
    expect(dockerfile).toMatch(/claude --version reported/);
  });

  test("Renovate tracks CODEX_VERSION", () => {
    const renovate = readFileSync(
      join(import.meta.dir, "..", "renovate.json"),
      "utf8",
    );
    expect(renovate).toContain("ARG CODEX_VERSION=");
  });
});

describe("runtime Dockerfile Piper download", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8");

  test("maps amd64 and arm64 to the matching release archive at the pinned version", () => {
    expect(dockerfile).toMatch(/^ARG PIPER_VERSION=\S+$/m);
    expect(dockerfile).toMatch(/dpkg --print-architecture/);
    expect(dockerfile).toMatch(/amd64\) PIPER_ARCH=x86_64 ;;/);
    expect(dockerfile).toMatch(/arm64\) PIPER_ARCH=aarch64 ;;/);
    expect(dockerfile).toContain(
      "releases/download/${PIPER_VERSION}/piper_linux_${PIPER_ARCH}.tar.gz",
    );
    expect(dockerfile).not.toContain("piper_linux_x86_64.tar.gz");
  });

  test("fails the build on any other architecture and keeps the curl retry flags", () => {
    expect(dockerfile).toMatch(
      /\*\) echo "Unsupported architecture[^"]*" >&2; exit 1 ;;/,
    );
    expect(dockerfile).toMatch(
      /curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 --connect-timeout 15 -o \/tmp\/piper\.tar\.gz/,
    );
  });

  test("shell mapping selects the right archive and rejects others", () => {
    // The Dockerfile has several `RUN case ... esac` blocks (e.g. gitleaks);
    // pick the Piper one so a new arch-mapped install above it cannot shadow it.
    const case_ = [...dockerfile.matchAll(/RUN (case [\s\S]*?esac)/g)]
      .map((m) => m[1])
      .find((block) => block.includes("PIPER_ARCH")) as string;
    const sh = (arch: string) =>
      Bun.spawnSync(
        [
          "sh",
          "-c",
          `dpkg() { echo ${arch}; }; ${case_.replace(/\\\n/g, "\n")}; echo "$PIPER_ARCH"`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
    expect(sh("amd64").stdout.toString().trim()).toBe("x86_64");
    expect(sh("arm64").stdout.toString().trim()).toBe("aarch64");
    const bad = sh("riscv64");
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("Unsupported architecture");
  });
});

describe("runtime Dockerfile gitleaks download", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8");

  test("verifies the sha256 checksum before extracting the archive", () => {
    expect(dockerfile).toMatch(/^ARG GITLEAKS_VERSION=\S+$/m);
    expect(dockerfile).toMatch(/^ARG GITLEAKS_SHA256_AMD64=[0-9a-f]{64}$/m);
    expect(dockerfile).toMatch(/^ARG GITLEAKS_SHA256_ARM64=[0-9a-f]{64}$/m);
    const verify = dockerfile.indexOf(
      'echo "${GL_SHA256}  /tmp/${archive}" | sha256sum -c -',
    );
    const extract = dockerfile.indexOf(
      'tar -xzf "/tmp/${archive}" -C /usr/local/bin gitleaks',
    );
    expect(verify).toBeGreaterThan(-1);
    expect(extract).toBeGreaterThan(verify);
  });

  test("shell mapping selects the right archive and checksum and rejects others", () => {
    const case_ = [...dockerfile.matchAll(/RUN (case [\s\S]*?esac)/g)]
      .map((m) => m[1])
      .find((block) => block.includes("GL_ARCH")) as string;
    const sh = (arch: string) =>
      Bun.spawnSync(
        [
          "sh",
          "-c",
          `GITLEAKS_SHA256_AMD64=sha-amd64; GITLEAKS_SHA256_ARM64=sha-arm64; dpkg() { echo ${arch}; }; ${case_.replace(/\\\n/g, "\n")}; echo "$GL_ARCH $GL_SHA256"`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
    expect(sh("amd64").stdout.toString().trim()).toBe("x64 sha-amd64");
    expect(sh("arm64").stdout.toString().trim()).toBe("arm64 sha-arm64");
    const bad = sh("riscv64");
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("Unsupported architecture");
  });
});

describe("runtime Dockerfile betterleaks download", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8");

  test("verifies the sha256 checksum before extracting the archive", () => {
    expect(dockerfile).toMatch(/^ARG BETTERLEAKS_VERSION=\S+$/m);
    expect(dockerfile).toMatch(/^ARG BETTERLEAKS_SHA256_AMD64=[0-9a-f]{64}$/m);
    expect(dockerfile).toMatch(/^ARG BETTERLEAKS_SHA256_ARM64=[0-9a-f]{64}$/m);
    const verify = dockerfile.indexOf(
      'echo "${BL_SHA256}  /tmp/${archive}" | sha256sum -c -',
    );
    const extract = dockerfile.indexOf(
      'tar -xzf "/tmp/${archive}" -C /usr/local/bin betterleaks',
    );
    expect(verify).toBeGreaterThan(-1);
    expect(extract).toBeGreaterThan(verify);
  });

  test("shell mapping selects the right archive and checksum and rejects others", () => {
    const case_ = [...dockerfile.matchAll(/RUN (case [\s\S]*?esac)/g)]
      .map((m) => m[1])
      .find((block) => block.includes("BL_ARCH")) as string;
    const sh = (arch: string) =>
      Bun.spawnSync(
        [
          "sh",
          "-c",
          `BETTERLEAKS_SHA256_AMD64=sha-amd64; BETTERLEAKS_SHA256_ARM64=sha-arm64; dpkg() { echo ${arch}; }; ${case_.replace(/\\\n/g, "\n")}; echo "$BL_ARCH $BL_SHA256"`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
    expect(sh("amd64").stdout.toString().trim()).toBe("x64 sha-amd64");
    expect(sh("arm64").stdout.toString().trim()).toBe("arm64 sha-arm64");
    const bad = sh("riscv64");
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("Unsupported architecture");
  });

  test("Renovate tracks BETTERLEAKS_VERSION", () => {
    const renovate = readFileSync(
      join(import.meta.dir, "..", "renovate.json"),
      "utf8",
    );
    expect(renovate).toContain("ARG BETTERLEAKS_VERSION=");
  });

  test("Renovate keeps Betterleaks out of the routine update group", () => {
    const { packageRules } = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "renovate.json"), "utf8"),
    ) as {
      packageRules: { matchPackageNames?: string[]; groupName?: string }[];
    };
    const routine = packageRules.findIndex(
      (rule) => rule.groupName === "routine dependency updates",
    );
    const own = packageRules.findIndex((rule) =>
      rule.matchPackageNames?.includes("betterleaks/betterleaks"),
    );
    // Later rules win, so the override only works after the routine rule.
    expect(routine).toBeGreaterThan(-1);
    expect(own).toBeGreaterThan(routine);
    expect(packageRules[own]?.groupName).toBe("betterleaks");
  });
});
