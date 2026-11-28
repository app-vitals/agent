import { describe, expect, test } from "bun:test";
import {
  createPluginSyncGate,
  PLUGIN_REFRESH_INTERVAL_MS,
} from "./plugin-sync-gate.ts";

function setup(refreshIntervalMs?: number) {
  let clock = 1_000_000;
  let runs = 0;
  const gate = createPluginSyncGate({ refreshIntervalMs, now: () => clock });
  return {
    gate,
    install: async () => {
      runs++;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    runs: () => runs,
  };
}

const bundle = (plugins: string[], marketplaces: string[] = []) => ({
  plugins,
  marketplaces,
});

describe("createPluginSyncGate", () => {
  test("runs the install on the first tick", async () => {
    const t = setup();
    expect(await t.gate.run(bundle(["a@m"]), t.install)).toBe(true);
    expect(t.runs()).toBe(1);
  });

  test("skips an unchanged bundle inside the refresh interval", async () => {
    const t = setup();
    await t.gate.run(bundle(["a@m"]), t.install);
    t.advance(60_000);
    expect(await t.gate.run(bundle(["a@m"]), t.install)).toBe(false);
    expect(t.runs()).toBe(1);
  });

  test("runs again as soon as the plugins change", async () => {
    const t = setup();
    await t.gate.run(bundle(["a@m"]), t.install);
    t.advance(60_000);
    expect(await t.gate.run(bundle(["a@m", "b@m"]), t.install)).toBe(true);
    expect(t.runs()).toBe(2);
  });

  test("runs again as soon as the marketplaces change", async () => {
    const t = setup();
    await t.gate.run(bundle(["a@m"], ["m@main"]), t.install);
    t.advance(60_000);
    expect(await t.gate.run(bundle(["a@m"], ["m@next"]), t.install)).toBe(true);
    expect(t.runs()).toBe(2);
  });

  test("runs when a plugin is removed, including down to an empty bundle", async () => {
    const t = setup();
    await t.gate.run(bundle(["a@m"]), t.install);
    expect(await t.gate.run(bundle([]), t.install)).toBe(true);
    expect(t.runs()).toBe(2);
  });

  test("re-runs an unchanged bundle once the refresh interval has passed", async () => {
    const t = setup();
    await t.gate.run(bundle(["a@m"]), t.install);
    t.advance(PLUGIN_REFRESH_INTERVAL_MS - 1);
    expect(await t.gate.run(bundle(["a@m"]), t.install)).toBe(false);
    t.advance(1);
    expect(await t.gate.run(bundle(["a@m"]), t.install)).toBe(true);
    expect(t.runs()).toBe(2);
  });

  test("measures the refresh interval from the last run, not the last skip", async () => {
    const t = setup(120_000);
    await t.gate.run(bundle(["a@m"]), t.install);
    t.advance(60_000);
    await t.gate.run(bundle(["a@m"]), t.install);
    t.advance(60_000);
    expect(await t.gate.run(bundle(["a@m"]), t.install)).toBe(true);
  });

  test("retries on the next tick after the install throws", async () => {
    const t = setup();
    const failing = async () => {
      throw new Error("claude not found");
    };
    await expect(t.gate.run(bundle(["a@m"]), failing)).rejects.toThrow(
      "claude not found",
    );
    t.advance(60_000);
    expect(await t.gate.run(bundle(["a@m"]), t.install)).toBe(true);
    expect(t.runs()).toBe(1);
  });
});
