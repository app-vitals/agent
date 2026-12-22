/**
 * Integration: the reported baked list follows the active runtime — a
 * marketplace dir counts only when it carries that runtime's manifest.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { reportBakedMarketplaces } from "./baked-marketplaces-reporter.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function put(root: string, rel: string) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "{}");
}

async function reported(runtime: string, root: string): Promise<string[]> {
  let body = "";
  const fetchFn = (async (_u: unknown, init?: RequestInit) => {
    body = init?.body as string;
    return new Response("{}");
  }) as typeof fetch;
  await reportBakedMarketplaces({
    apiUrl: "http://admin",
    agentId: "a1",
    apiKey: "k",
    root,
    fetchFn,
    env: { SHIPWRIGHT_AGENT_RUNTIME: runtime },
  });
  return JSON.parse(body).names;
}

describe("reportBakedMarketplaces per runtime", () => {
  test("claude and codex each see only their own manifests", async () => {
    const root = mkdtempSync(join(tmpdir(), "baked-rt-"));
    roots.push(root);
    put(root, "both/.claude-plugin/marketplace.json");
    put(root, "both/.agents/plugins/marketplace.json");
    put(root, "claude-only/.claude-plugin/marketplace.json");
    put(root, "codex-only/.agents/plugins/marketplace.json");
    expect((await reported("claude", root)).sort()).toEqual([
      "both",
      "claude-only",
    ]);
    expect((await reported("codex", root)).sort()).toEqual([
      "both",
      "codex-only",
    ]);
  });
});
