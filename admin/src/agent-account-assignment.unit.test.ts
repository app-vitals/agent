import { describe, expect, it } from "bun:test";
import {
  reconcileAgentAfterAccountChange,
  reconcileAgentAfterServicesChange,
  reconcileAgentAfterSpecialtyChange,
} from "./agent-account-assignment.ts";

interface Result {
  recreated: string[];
  orphans: string[];
  failed: Array<{ agentId: string; error: string }>;
  updated: string[];
  migrated: string[];
  noOwner: string[];
  dryRun: boolean;
}
const EMPTY: Result = {
  recreated: [],
  migrated: [],
  noOwner: [],
  dryRun: false,
  orphans: [],
  failed: [],
  updated: [],
};

function makeProvisioner(
  impl: (agents: unknown[]) => Promise<Result> = async () => EMPTY,
) {
  const calls: unknown[][] = [];
  return {
    calls,
    reconcile: async (agents: unknown[]) => {
      calls.push(agents);
      return impl(agents);
    },
  };
}

const agent = { id: "a1", name: "Bot", selfHosted: false, accountId: "acct" };

describe("reconcileAgentAfterAccountChange", () => {
  it("reconciles exactly the one in-cluster agent with its new accountId", async () => {
    const p = makeProvisioner();
    expect(await reconcileAgentAfterAccountChange(p, agent)).toBeUndefined();
    expect(p.calls).toEqual([[{ id: "a1", slug: "Bot", accountId: "acct" }]]);
  });

  it("carries the agent's owner and identity fields into the reconcile target", async () => {
    const p = makeProvisioner();
    await reconcileAgentAfterAccountChange(p, {
      ...agent,
      ownerEmail: "jane.doe@example.com",
      anthropicIdentityName: "jane-doe-a1",
      anthropicServiceAccountId: "svac_1",
      anthropicFederationRuleId: "fdrl_1",
      k8sServiceAccountName: "a1",
    });
    expect(p.calls).toEqual([
      [
        {
          id: "a1",
          slug: "Bot",
          accountId: "acct",
          ownerEmail: "jane.doe@example.com",
          anthropicIdentityName: "jane-doe-a1",
          anthropicServiceAccountId: "svac_1",
          anthropicFederationRuleId: "fdrl_1",
          k8sServiceAccountName: "a1",
        },
      ],
    ]);
  });

  it("passes null for a cleared account", async () => {
    const p = makeProvisioner();
    await reconcileAgentAfterAccountChange(p, { ...agent, accountId: null });
    expect(p.calls).toEqual([[{ id: "a1", slug: "Bot", accountId: null }]]);
  });

  it("skips self-hosted agents", async () => {
    const p = makeProvisioner();
    await reconcileAgentAfterAccountChange(p, { ...agent, selfHosted: true });
    expect(p.calls).toEqual([]);
  });

  it("returns a warning when reconcile reports a failure for the agent", async () => {
    const p = makeProvisioner(async () => ({
      ...EMPTY,
      failed: [{ agentId: "a1", error: "k8s down" }],
    }));
    expect(await reconcileAgentAfterAccountChange(p, agent)).toContain(
      "k8s down",
    );
  });

  it("returns a warning instead of throwing when reconcile throws", async () => {
    const p = makeProvisioner(async () => {
      throw new Error("boom");
    });
    expect(await reconcileAgentAfterAccountChange(p, agent)).toContain("boom");
  });
});

describe("reconcileAgentAfterSpecialtyChange", () => {
  it("reconciles the workload with the new specialty", async () => {
    const p = makeProvisioner();
    expect(
      await reconcileAgentAfterSpecialtyChange(p, {
        ...agent,
        specialty: "specialist",
      }),
    ).toBeUndefined();
    expect(p.calls[0]?.[0]).toMatchObject({
      id: "a1",
      specialty: "specialist",
    });
  });

  it("skips self-hosted agents", async () => {
    const p = makeProvisioner();
    await reconcileAgentAfterSpecialtyChange(p, { ...agent, selfHosted: true });
    expect(p.calls).toEqual([]);
  });

  it("returns a warning when the reconcile throws", async () => {
    const p = makeProvisioner(async () => {
      throw new Error("boom");
    });
    expect(await reconcileAgentAfterSpecialtyChange(p, agent)).toContain(
      "specialty updated",
    );
  });
});

describe("services in reconcile targets", () => {
  it("passes stored services as a normalized list, null as empty", async () => {
    const p = makeProvisioner();
    await reconcileAgentAfterServicesChange(p, {
      ...agent,
      services: { db: { image: "postgres:16" } },
    });
    await reconcileAgentAfterAccountChange(p, { ...agent, services: null });
    await reconcileAgentAfterAccountChange(p, agent);
    const targets = p.calls.map((c) => c[0] as Record<string, unknown>);
    expect(targets[0]?.services).toEqual([
      {
        name: "db",
        image: "postgres:16",
        environment: {},
        ports: [],
        volumes: [],
      },
    ]);
    expect(targets[1]?.services).toEqual([]);
    expect("services" in (targets[2] ?? {})).toBe(false);
  });

  it("warns when the services reconcile fails", async () => {
    const p = makeProvisioner(async () => {
      throw new Error("boom");
    });
    expect(await reconcileAgentAfterServicesChange(p, agent)).toBe(
      "services updated, but reconciling the agent workload failed: boom",
    );
  });
});
