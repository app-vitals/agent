import { describe, expect, it } from "bun:test";
import {
  brokerDecision,
  deriveAdminPolicy,
} from "@app-vitals/agent-admin/default-credential-routes";
import { policyAllows } from "./credential-broker-policy.ts";

const AGENT = "agent-abc123";

describe("default admin route policy", () => {
  it("agrees with the runtime broker's own policy check", () => {
    const { policy } = deriveAdminPolicy(AGENT);
    const probes: Array<[string, string]> = [
      ["GET", `/agents/${AGENT}/config`],
      ["POST", `/agents/${AGENT}/tokens`],
      ["POST", `/agents/${AGENT}/envs`],
      ["DELETE", `/agents/${AGENT}/crons/c1`],
      ["GET", `/agents/${AGENT}/crons/c1/runs`],
      ["GET", "/agents/other/config"],
    ];
    for (const [m, p] of probes) {
      expect(brokerDecision(policy, m, p) === "allow").toBe(
        policyAllows(policy, m, p),
      );
    }
  });
});
