import { describe, expect, it } from "bun:test";
import {
  detectRuntimeCliVersion,
  detectRuntimeCliVersions,
  parseCodexVersion,
  selectActiveCliVersion,
  UNKNOWN_CLI_VERSION,
} from "./cli-version.ts";

describe("parseCodexVersion", () => {
  it("parses 'codex-cli <semver>'", () => {
    expect(parseCodexVersion("codex-cli 0.77.0\n")).toBe("0.77.0");
  });
  it("returns null without a semver", () => {
    expect(parseCodexVersion("nope")).toBeNull();
  });
});

describe("detectRuntimeCliVersion", () => {
  it("probes `claude --version` for the claude runtime", async () => {
    const calls: string[][] = [];
    const v = await detectRuntimeCliVersion("claude", async (cmd) => {
      calls.push(cmd);
      return "2.1.236 (Claude Code)";
    });
    expect(v).toBe("2.1.236");
    expect(calls).toEqual([["claude", "--version"]]);
  });

  it("probes `codex --version` for the codex runtime", async () => {
    const calls: string[][] = [];
    const v = await detectRuntimeCliVersion("codex", async (cmd) => {
      calls.push(cmd);
      return "codex-cli 0.77.0";
    });
    expect(v).toBe("0.77.0");
    expect(calls).toEqual([["codex", "--version"]]);
  });

  it("returns 'unknown' when the codex exec rejects or throws", async () => {
    expect(
      await detectRuntimeCliVersion("codex", async () => {
        throw new Error("ENOENT");
      }),
    ).toBe(UNKNOWN_CLI_VERSION);
    expect(
      await detectRuntimeCliVersion("codex", () => {
        throw new Error("sync");
      }),
    ).toBe(UNKNOWN_CLI_VERSION);
  });

  it("returns 'unknown' on garbage output or timeout", async () => {
    expect(await detectRuntimeCliVersion("codex", async () => "garbage")).toBe(
      UNKNOWN_CLI_VERSION,
    );
    expect(
      await detectRuntimeCliVersion("codex", () => new Promise(() => {}), 10),
    ).toBe(UNKNOWN_CLI_VERSION);
  });
});

describe("detectRuntimeCliVersions", () => {
  it("probes both CLIs, each failing soft on its own", async () => {
    const v = await detectRuntimeCliVersions(async (cmd) => {
      if (cmd[0] === "claude") return "2.1.236 (Claude Code)";
      throw new Error("ENOENT");
    });
    expect(v).toEqual({ claude: "2.1.236", codex: UNKNOWN_CLI_VERSION });
  });
});

describe("selectActiveCliVersion", () => {
  const versions = { claude: "2.1.236", codex: "0.77.0" };
  it("returns the version of the runtime asked for", () => {
    expect(selectActiveCliVersion(versions, "claude")).toEqual({
      runtime: "claude",
      version: "2.1.236",
    });
    expect(selectActiveCliVersion(versions, "codex")).toEqual({
      runtime: "codex",
      version: "0.77.0",
    });
  });
  it("returns 'unknown' for a runtime that was never probed", () => {
    expect(selectActiveCliVersion({}, "codex")).toEqual({
      runtime: "codex",
      version: UNKNOWN_CLI_VERSION,
    });
  });
});
