/**
 * Unit matrix for the runtime-aware required-env check
 * (AgentService.getDetail → missingRequiredEnv): runtime x credentials x federation.
 */

import { describe, expect, it } from "bun:test";
import { SPECIALIST_TYPE } from "@app-vitals/agent-lib/specialist-type";
import { AgentService } from "./agents.ts";
import type { SpecialtyTypeResolver } from "./specialty-types.ts";

const registry: SpecialtyTypeResolver = {
  getType: () => SPECIALIST_TYPE,
  tryGetType: () => SPECIALIST_TYPE,
  listTypes: () => [{ name: "specialist", displayName: "Specialist" }],
};

interface Case {
  runtime?: string; // stored SHIPWRIGHT_AGENT_RUNTIME value
  keys?: string[]; // other AgentEnv keys present
  ruleId?: string | null; // per-agent federation rule
  sharedFederation?: boolean;
  selfHosted?: boolean;
}

async function missing(c: Case): Promise<string[]> {
  const envRows = [
    ...(c.keys ?? []).map((key) => ({ key, value: "x" })),
    ...(c.runtime
      ? [{ key: "SHIPWRIGHT_AGENT_RUNTIME", value: c.runtime }]
      : []),
  ];
  const agentRow = {
    id: "a1",
    specialty: "specialist",
    selfHosted: c.selfHosted ?? false,
    anthropicFederationRuleId: c.ruleId ?? null,
  };
  const prisma = {
    agent: { findUnique: async () => agentRow },
    agentEnv: {
      findMany: async () => envRows.map((r) => ({ key: r.key })),
      findFirst: async ({ where }: { where: { key: string } }) =>
        envRows.find((r) => r.key === where.key) ?? null,
    },
  };
  const service = new AgentService(prisma as never, registry, undefined, {
    crypto: { decrypt: (v: string) => v },
    anthropicFederationEnabled: c.sharedFederation ?? false,
  });
  const detail = await service.getDetail("a1");
  return detail?.missingRequiredEnv ?? [];
}

const CLAUDE_GROUP = "CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY";

describe("missingRequiredEnv per runtime", () => {
  it("claude (default runtime) with no credential reports the any-of group", async () => {
    expect(await missing({})).toEqual([CLAUDE_GROUP]);
    expect(await missing({ runtime: "claude" })).toEqual([CLAUDE_GROUP]);
  });

  it.each([["CLAUDE_CODE_OAUTH_TOKEN"], ["ANTHROPIC_API_KEY"]])(
    "claude with only %s is satisfied (API-key-only false positive fixed)",
    async (key) => {
      expect(await missing({ keys: [key] })).toEqual([]);
    },
  );

  it("codex without CODEX_API_KEY names it, even with a Claude credential", async () => {
    expect(
      await missing({ runtime: "codex", keys: ["CLAUDE_CODE_OAUTH_TOKEN"] }),
    ).toEqual(["CODEX_API_KEY"]);
  });

  it("codex with CODEX_API_KEY shows no warning", async () => {
    expect(
      await missing({ runtime: "codex", keys: ["CODEX_API_KEY"] }),
    ).toEqual([]);
  });

  it("an unknown runtime falls back to the Claude default list", async () => {
    expect(await missing({ runtime: "gemini-x" })).toEqual([
      "CLAUDE_CODE_OAUTH_TOKEN",
    ]);
  });

  describe("federation", () => {
    it("a per-agent federated claude agent is never reported missing a Claude credential", async () => {
      expect(await missing({ ruleId: "rule-1" })).toEqual([]);
    });
    it("a shared-federation non-self-hosted claude agent is never reported missing", async () => {
      expect(await missing({ sharedFederation: true })).toEqual([]);
    });
    it("a self-hosted agent under shared federation still needs a credential", async () => {
      expect(
        await missing({ sharedFederation: true, selfHosted: true }),
      ).toEqual([CLAUDE_GROUP]);
    });
    it("federation does not excuse a missing Codex key", async () => {
      expect(await missing({ runtime: "codex", ruleId: "rule-1" })).toEqual([
        "CODEX_API_KEY",
      ]);
    });
  });
});

describe("additive type contract", () => {
  it("a type with only requiredEnv behaves as before", async () => {
    const legacy: SpecialtyTypeResolver = {
      ...registry,
      getType: () => ({
        ...SPECIALIST_TYPE,
        requiredEnvByRuntime: undefined,
        requiredEnv: ["CLAUDE_CODE_OAUTH_TOKEN"],
      }),
    };
    const prisma = {
      agent: {
        findUnique: async () => ({ id: "a1", specialty: "specialist" }),
      },
      agentEnv: { findMany: async () => [] },
    };
    const detail = await new AgentService(prisma as never, legacy).getDetail(
      "a1",
    );
    expect(detail?.missingRequiredEnv).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
  });
});

describe("missingRequiredEnv and the GitHub PAT", () => {
  const patType = {
    ...SPECIALIST_TYPE,
    requiredEnv: ["GH_TOKEN"],
    requiredEnvByRuntime: undefined,
  };
  const patRegistry: SpecialtyTypeResolver = {
    getType: () => patType,
    tryGetType: () => patType,
    listTypes: () => [{ name: "specialist", displayName: "Specialist" }],
  };

  async function missingPat(
    recordNames: string[],
    envKeys: string[] = [],
  ): Promise<string[]> {
    const prisma = {
      agent: {
        findUnique: async () => ({ id: "a1", specialty: "specialist" }),
      },
      agentEnv: { findMany: async () => envKeys.map((key) => ({ key })) },
      agentRuntimeCredential: {
        findFirst: async ({ where }: { where: { name: string } }) =>
          recordNames.includes(where.name) ? { name: where.name } : null,
      },
    };
    const service = new AgentService(prisma as never, patRegistry);
    return (await service.getDetail("a1"))?.missingRequiredEnv ?? [];
  }

  it("counts a PAT held only in the runtime credential record", async () => {
    expect(await missingPat(["GH_TOKEN"])).toEqual([]);
    expect(await missingPat([])).toEqual(["GH_TOKEN"]);
  });

  it("is not satisfied by an env bundle row, which the runtime ignores", async () => {
    expect(await missingPat([], ["GH_TOKEN"])).toEqual(["GH_TOKEN"]);
    expect(await missingPat(["GH_TOKEN"], ["GH_TOKEN"])).toEqual([]);
  });
});
