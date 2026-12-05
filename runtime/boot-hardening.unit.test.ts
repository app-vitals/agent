/**
 * startAgent must make the process non-dumpable before reading config or
 * secrets, and abort startup if hardening fails on Linux.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAgent } from "./boot.ts";

describe("startAgent — process hardening order", () => {
  const home = mkdtempSync(join(tmpdir(), "boot-hardening-"));
  const savedHome = process.env.AGENT_HOME;
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AGENT_HOME;
    else process.env.AGENT_HOME = savedHome;
  });

  test("failing prctl aborts startup before any config/home setup", async () => {
    process.env.AGENT_HOME = home;
    const calls: Array<[number, number]> = [];
    const prctl = (opt: number, arg: number) => {
      calls.push([opt, arg]);
      return -1;
    };
    await expect(startAgent([], { prctl, platform: "linux" })).rejects.toThrow(
      "prctl(PR_SET_DUMPABLE, 0) returned -1",
    );
    expect(calls).toEqual([[4, 0]]);
    // Nothing was created under AGENT_HOME: config/setup never ran.
    expect(readdirSync(home)).toEqual([]);
    rmSync(home, { recursive: true, force: true });
  });
});
