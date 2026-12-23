/**
 * Every /agents/** route in the committed platform spec needs an explicit
 * tools-token decision, and the table may not name routes the spec lacks.
 */
import { describe, expect, it } from "bun:test";
import spec from "../openapi.platform.json";
import { TOOLS_TOKEN_POLICY } from "./tools-token-policy.ts";

const METHODS = ["get", "post", "put", "patch", "delete"];

const specRoutes = Object.entries(
  (spec as { paths: Record<string, Record<string, unknown>> }).paths,
)
  .filter(([path]) => path === "/agents" || path.startsWith("/agents/"))
  .flatMap(([path, ops]) =>
    Object.keys(ops)
      .filter((m) => METHODS.includes(m))
      .map((m) => `${m.toUpperCase()} ${path}`),
  );

describe("tools-token policy vs platform spec", () => {
  it("covers every /agents/** route with an explicit decision", () => {
    const decided = new Set(
      TOOLS_TOKEN_POLICY.map((r) => `${r.method} ${r.path}`),
    );
    const missing = specRoutes.filter((r) => !decided.has(r));
    expect(missing).toEqual([]);
  });

  it("has no stale /agents/** entries absent from the spec", () => {
    const inSpec = new Set(specRoutes);
    const stale = TOOLS_TOKEN_POLICY.filter(
      (r) => r.path === "/agents" || r.path.startsWith("/agents/"),
    )
      .map((r) => `${r.method} ${r.path}`)
      .filter((r) => !inSpec.has(r));
    expect(stale).toEqual([]);
  });

  it("every decision is allow or deny", () => {
    for (const r of TOOLS_TOKEN_POLICY) {
      expect(["allow", "deny"]).toContain(r.decision);
    }
  });
});
