/**
 * Boot-wiring shape: one dispatching runner, fake adapters, the live config
 * flipped between calls (as config sync does through process.env).
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  createDispatchingRunner,
  type DispatchableRunner,
  RUNTIME_ENV_KEY,
} from "./dispatching-runner.ts";

function fake(tag: string, calls: string[]): DispatchableRunner {
  return (async (message: string) => {
    calls.push(`${tag}:${message}`);
    return { result: tag };
  }) as unknown as DispatchableRunner;
}

const saved = process.env[RUNTIME_ENV_KEY];
afterEach(() => {
  if (saved === undefined) delete process.env[RUNTIME_ENV_KEY];
  else process.env[RUNTIME_ENV_KEY] = saved;
});

describe("dispatching runner over live process.env", () => {
  it("applies a setting change on the next call with no rebuild", async () => {
    const calls: string[] = [];
    const run = createDispatchingRunner({
      runners: { claude: fake("claude", calls), codex: fake("codex", calls) },
    });
    delete process.env[RUNTIME_ENV_KEY];
    await run("a");
    process.env[RUNTIME_ENV_KEY] = "codex";
    await run("b");
    process.env[RUNTIME_ENV_KEY] = "claude";
    await run("c");
    process.env[RUNTIME_ENV_KEY] = "bogus";
    await run("d");
    expect(calls).toEqual(["claude:a", "codex:b", "claude:c", "claude:d"]);
  });
});
