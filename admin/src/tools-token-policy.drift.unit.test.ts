import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  RUNTIME_TOKEN_DENYLIST,
  RUNTIME_TOKEN_POLICY,
  runtimeTokenDecision,
  runtimeTokenPolicyDecision,
} from "./tools-token-policy.ts";

interface AgentCall {
  method: string;
  path: string;
}

const METHODS = "GET|POST|PUT|PATCH|DELETE";

/** Replace `${...}` interpolations with a `{id}` placeholder segment. */
function normalizeInterpolations(path: string): string {
  return path.replace(/\$\{[^}]*\}/g, "{id}");
}

/**
 * Finds every `/agents/...` call in a runtime source string: string/template
 * literals that start with `/agents/`, openapi-fetch `.METHOD("/agents/...")`
 * calls and `agentUrl(apiUrl, agentId, "suffix")` helper calls. The method is
 * the openapi-fetch verb, else the nearest following `method: "X"` or
 * `patchRun(`, else GET.
 */
export function scanAgentCalls(source: string): AgentCall[] {
  const calls: AgentCall[] = [];
  const literal = /(["'`])(?:\$\{[^}]*\})?(\/agents\/(?:(?!\1)[^\n])*)\1/g;
  const helper = /agentUrl\([^,]+,[^,]+,\s*["'`]([^"'`]+)["'`],?\s*\)/g;
  const sites: { index: number; path: string; verb?: string }[] = [];
  for (const m of source.matchAll(literal)) {
    const path = m[2] as string;
    if (path.endsWith("${suffix}")) continue; // the agentUrl helper body itself
    const before = source.slice(Math.max(0, (m.index ?? 0) - 40), m.index);
    const verb = new RegExp(`\\.(${METHODS})\\(\\s*$`).exec(before)?.[1];
    sites.push({
      index: m.index ?? 0,
      path: normalizeInterpolations(path),
      verb,
    });
  }
  for (const m of source.matchAll(helper)) {
    sites.push({ index: m.index ?? 0, path: `/agents/{id}/${m[1]}` });
  }
  for (const s of sites) {
    const after = source.slice(s.index);
    const found = new RegExp(
      `method:\\s*["'](${METHODS})["']|(patchRun)\\(`,
    ).exec(after);
    const method = s.verb ?? (found?.[2] ? "PATCH" : found?.[1]) ?? "GET";
    calls.push({ method, path: s.path });
  }
  return calls;
}

/** Calls in `source` that the runtime policy table does not list. */
export function unlistedAgentCalls(source: string): AgentCall[] {
  return scanAgentCalls(source).filter(
    (c) => runtimeTokenPolicyDecision(c.method, c.path) === "unlisted",
  );
}

describe("scanAgentCalls", () => {
  it("normalizes interpolations and reads the method", () => {
    const src = [
      "const url = `${apiUrl}/agents/${agentId}/things/${thingId}`;",
      'await fetch(url, { method: "PUT" });',
    ].join("\n");
    expect(scanAgentCalls(src)).toEqual([
      { method: "PUT", path: "/agents/{id}/things/{id}" },
    ]);
  });

  it("reads openapi-fetch verbs and defaults to GET", () => {
    expect(scanAgentCalls('x.POST("/agents/{id}/things", {});')).toEqual([
      { method: "POST", path: "/agents/{id}/things" },
    ]);
    expect(scanAgentCalls("fetch(`${u}/agents/${a}/x`)")).toEqual([
      { method: "GET", path: "/agents/{id}/x" },
    ]);
  });

  it("expands agentUrl helper calls", () => {
    expect(scanAgentCalls('agentUrl(u, a, "credential-routes")')).toEqual([
      { method: "GET", path: "/agents/{id}/credential-routes" },
    ]);
  });
});

describe("drift check helper", () => {
  it("flags an unlisted call in a synthetic source", () => {
    const src = 'const r = await client.POST("/agents/{id}/secrets", {});';
    expect(unlistedAgentCalls(src)).toEqual([
      { method: "POST", path: "/agents/{id}/secrets" },
    ]);
  });

  it("passes a listed call", () => {
    const src = 'const r = await client.GET("/agents/{id}/config", {});';
    expect(unlistedAgentCalls(src)).toEqual([]);
  });
});

describe("runtime admin client drift", () => {
  const dir = join(import.meta.dir, "../../runtime");
  const files = readdirSync(dir).filter(
    (f) => f.endsWith(".ts") && !/\.test\.ts$/.test(f),
  );

  it("scans the runtime sources and finds agent calls", () => {
    const all = files.flatMap((f) =>
      scanAgentCalls(readFileSync(join(dir, f), "utf8")),
    );
    expect(all.length).toBeGreaterThan(8);
  });

  for (const f of files) {
    it(`every /agents call in runtime/${f} is in RUNTIME_TOKEN_POLICY`, () => {
      expect(unlistedAgentCalls(readFileSync(join(dir, f), "utf8"))).toEqual(
        [],
      );
    });
  }
});

describe("runtimeTokenPolicyDecision", () => {
  it("allows every table entry", () => {
    for (const r of RUNTIME_TOKEN_POLICY) {
      expect(runtimeTokenPolicyDecision(r.method, r.path)).toBe("allow");
    }
  });

  it("denies every denylist entry", () => {
    for (const r of RUNTIME_TOKEN_DENYLIST) {
      expect(runtimeTokenPolicyDecision(r.method, r.path)).toBe("deny");
    }
  });

  it("returns unlisted for a route in neither list", () => {
    expect(runtimeTokenPolicyDecision("GET", "/agents/a1/nothing")).toBe(
      "unlisted",
    );
    expect(runtimeTokenPolicyDecision("DELETE", "/agents/a1/config")).toBe(
      "unlisted",
    );
  });

  it("deny wins over allow and agrees with runtimeTokenDecision", () => {
    expect(runtimeTokenPolicyDecision("POST", "/agents/a1/crons")).toBe("deny");
    expect(runtimeTokenPolicyDecision("GET", "/agents/a1/crons")).toBe("allow");
    for (const r of RUNTIME_TOKEN_POLICY) {
      expect(runtimeTokenDecision(r.method, r.path)).toBe("allow");
    }
  });
});
