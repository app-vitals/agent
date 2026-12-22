import { describe, expect, it } from "bun:test";
import { createRunCodex } from "./codex-runner.ts";
import { RuntimeUnavailableError } from "./dispatching-runner.ts";

describe("createRunCodex", () => {
  it("rejects with RuntimeUnavailableError when the CLI is missing, without spawning", async () => {
    let spawned = 0;
    const run = createRunCodex({
      spawner: (() => {
        spawned++;
        throw new Error("should not spawn");
      }) as unknown as typeof Bun.spawn,
      sessions: { get: () => undefined, set: () => {} },
      workspace: process.cwd(),
      timeoutMs: 1000,
      idleTimeoutMs: 1000,
      hasBinary: () => false,
    });
    const err = await run("hi").catch((e) => e);
    expect(err).toBeInstanceOf(RuntimeUnavailableError);
    expect((err as RuntimeUnavailableError).runtime).toBe("codex");
    expect(spawned).toBe(0);
  });
});
