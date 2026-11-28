import { describe, expect, test } from "bun:test";
import { createAgentAccessChecks } from "./admin-ui.ts";

const unsorted = [
  { id: "3", name: "zeta" },
  { id: "2", name: "Alpha" },
  { id: "1", name: "alpha" },
  { id: "4", name: "Beta" },
];
const expected = ["1", "2", "4", "3"];

function make() {
  const all = [...unsorted];
  const checks = createAgentAccessChecks({
    agentService: {
      listAll: async () => all,
      listByIds: async () => all,
    } as never,
    callerScopeResolver: (async () => ({
      kind: "agents",
      agentIds: ["1"],
    })) as never,
  });
  return { checks, all };
}

describe("resolveAccessibleAgents ordering", () => {
  test("admin path sorts case-insensitively by name, id tiebreak", async () => {
    const { checks, all } = make();
    const out = await checks.resolveAccessibleAgents("a@x.com", true);
    expect(out.map((a) => a.id)).toEqual(expected);
    expect(all.map((a) => a.id)).toEqual(["3", "2", "1", "4"]);
  });
  test("non-admin path sorts the same way", async () => {
    const { checks } = make();
    const out = await checks.resolveAccessibleAgents("a@x.com", false);
    expect(out.map((a) => a.id)).toEqual(expected);
  });
});
