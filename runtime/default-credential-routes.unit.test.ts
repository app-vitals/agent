import { describe, expect, it } from "bun:test";
import {
  brokerDecision,
  buildDefaultCredentialRoutes,
} from "../admin/src/default-credential-routes.ts";
import { policyAllows } from "./credential-broker-policy.ts";

const AGENT = "agent-abc123";

describe("default route policy", () => {
  it("agrees with the runtime broker's own policy check", () => {
    const routes = buildDefaultCredentialRoutes({
      agentId: AGENT,
      taskStoreUrl: "http://task-store",
      adminUrl: "http://admin",
      chatUrl: "http://chat",
    });
    const probes: Array<[string, string]> = [
      ["GET", `/agents/${AGENT}/config`],
      ["POST", `/agents/${AGENT}/tokens`],
      ["POST", `/agents/${AGENT}/envs`],
      ["DELETE", `/agents/${AGENT}/crons/c1`],
      ["GET", `/agents/${AGENT}/crons/c1/runs`],
      ["GET", "/agents/other/config"],
    ];
    expect(routes.map((r) => r.name)).toEqual(["task-store", "admin", "chat"]);
    for (const { policy } of routes) {
      for (const [m, p] of probes) {
        expect(brokerDecision(policy, m, p)).toBe("allow");
        expect(policyAllows(policy, m, p)).toBe(true);
      }
    }
  });
});
