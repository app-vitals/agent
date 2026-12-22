/**
 * Unit tests for createHealthApp() in agent/src/runtime/health.ts
 *
 * Uses Hono's in-process app.request() — no real socket needed.
 */

import { describe, expect, test } from "bun:test";
import {
  createHealthApp,
  pluginHealthFields,
  pluginHealthState,
} from "./health.ts";
import { pluginSyncState } from "./plugins/sync-status.ts";
import type { PluginManager } from "./plugins/types.ts";

// ─── createHealthApp ──────────────────────────────────────────────────────────

describe("GET /health (createHealthApp)", () => {
  test("returns 200 with { status: 'ok' }", async () => {
    const app = createHealthApp();
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body).toEqual({ status: "ok" });
  });

  test("response is JSON", async () => {
    const app = createHealthApp();
    const res = await app.request("/health");
    expect(res.headers.get("content-type")).toContain("application/json");
  });
});

describe("unknown routes (createHealthApp)", () => {
  test("GET /other returns 404", async () => {
    const app = createHealthApp();
    const res = await app.request("/other");
    expect(res.status).toBe(404);
  });

  test("POST /health returns 404 (only GET is registered)", async () => {
    const app = createHealthApp();
    const res = await app.request("/health", { method: "POST" });
    expect(res.status).toBe(404);
  });
});

describe("pluginHealthFields", () => {
  const manager = (state: PluginManager["readInstalledState"]) =>
    ({ runtime: "codex", readInstalledState: state }) as PluginManager;

  test("is empty until boot wires the plugin manager", () => {
    pluginHealthState.current = null;
    expect(pluginHealthFields()).toEqual({});
  });

  test("reports runtime, installed versions and last sync", () => {
    pluginSyncState.last = { status: "ok", at: "2026-01-01T00:00:00.000Z" };
    pluginHealthState.current = () =>
      manager(() => ({
        plugins: {
          "shipwright@shipwright": [{ version: "1.0.0" }, { version: "1.1.0" }],
          "bare@mkt": [{}],
        },
      }));
    expect(pluginHealthFields()).toEqual({
      pluginRuntime: "codex",
      plugins: { "shipwright@shipwright": "1.1.0", "bare@mkt": null },
      pluginSync: { status: "ok", at: "2026-01-01T00:00:00.000Z" },
    });
    pluginHealthState.current = null;
    pluginSyncState.last = null;
  });

  test("never throws when the manager does", () => {
    pluginHealthState.current = () => {
      throw new Error("boom");
    };
    expect(pluginHealthFields()).toEqual({});
    pluginHealthState.current = null;
  });
});
