import { describe, expect, it } from "bun:test";
import type { AgentTokenKind } from "./agent-tokens.ts";
import {
  AgentToolsTokenService,
  TOOLS_TOKEN_ENV_KEY,
} from "./agent-tools-token.ts";
import { ApiError } from "./errors.ts";

function setup() {
  const active = new Map<string, { agentId: string; kind: AgentTokenKind }>();
  const env = new Map<string, string>();
  const created: Array<{ agentId: string; kind: AgentTokenKind }> = [];
  const patches: Array<{ key: string; secret: boolean }> = [];
  const errors: string[] = [];
  let n = 0;
  const failFor = new Set<string>();
  const unreadable = new Set<string>();
  const svc = new AgentToolsTokenService(
    {
      create: async (agentId: string, _l?: string, kind = "runtime") => {
        if (failFor.has(agentId)) throw new Error("boom");
        const raw = `raw-${++n}`;
        active.set(raw, { agentId, kind: kind as AgentTokenKind });
        created.push({ agentId, kind: kind as AgentTokenKind });
        return { token: {} as never, rawToken: raw };
      },
      validate: async (raw: string) => active.get(raw) ?? null,
    },
    {
      getValue: async (agentId: string) => {
        if (unreadable.has(agentId)) {
          throw new ApiError(500, "failed to decrypt agent env var");
        }
        return env.get(agentId) ?? null;
      },
      patch: async (
        agentId: string,
        e: Record<string, string>,
        secrets?: Set<string>,
      ) => {
        for (const [k, v] of Object.entries(e)) {
          env.set(agentId, v);
          patches.push({ key: k, secret: secrets?.has(k) ?? false });
        }
      },
    },
    { error: (m: string) => void errors.push(m) },
  );
  return {
    svc,
    active,
    env,
    created,
    patches,
    errors,
    failFor,
    unreadable,
  };
}

describe("AgentToolsTokenService.ensureToolsToken", () => {
  it("mints a tools token and stores it as a secret", async () => {
    const t = setup();
    expect(await t.svc.ensureToolsToken("a1")).toBe("created");
    expect(t.created).toEqual([{ agentId: "a1", kind: "tools" }]);
    expect(t.patches).toEqual([{ key: TOOLS_TOKEN_ENV_KEY, secret: true }]);
  });

  it("is idempotent", async () => {
    const t = setup();
    await t.svc.ensureToolsToken("a1");
    expect(await t.svc.ensureToolsToken("a1")).toBe("unchanged");
    expect(t.created).toHaveLength(1);
  });

  it("repairs a missing env row", async () => {
    const t = setup();
    await t.svc.ensureToolsToken("a1");
    t.env.delete("a1");
    expect(await t.svc.ensureToolsToken("a1")).toBe("created");
    expect(t.created).toHaveLength(2);
  });

  it("repairs a revoked token", async () => {
    const t = setup();
    await t.svc.ensureToolsToken("a1");
    t.active.clear();
    expect(await t.svc.ensureToolsToken("a1")).toBe("created");
  });

  it("replaces a stored value that is not this agent's tools token", async () => {
    const t = setup();
    t.active.set("rt", { agentId: "a1", kind: "runtime" });
    t.env.set("a1", "rt");
    expect(await t.svc.ensureToolsToken("a1")).toBe("created");
  });

  it("does not overwrite a stored value that cannot be decrypted", async () => {
    const t = setup();
    t.unreadable.add("a1");
    await expect(t.svc.ensureToolsToken("a1")).rejects.toBeInstanceOf(ApiError);
    expect(t.created).toHaveLength(0);
    expect(t.patches).toHaveLength(0);
  });

  it("ensureAll records an unreadable stored value as failed", async () => {
    const t = setup();
    t.unreadable.add("bad");
    const r = await t.svc.ensureAll([{ id: "bad" }, { id: "a1" }]);
    expect(r.created).toEqual(["a1"]);
    expect(r.failed).toEqual([
      { agentId: "bad", error: "failed to decrypt agent env var" },
    ]);
    expect(t.created.map((c) => c.agentId)).toEqual(["a1"]);
  });

  it("ensureAll logs a failure without stopping the rest or leaking tokens", async () => {
    const t = setup();
    t.failFor.add("bad");
    const r = await t.svc.ensureAll([
      { id: "a1" },
      { id: "bad" },
      { id: "a2" },
    ]);
    expect(r.created).toEqual(["a1", "a2"]);
    expect(r.failed.map((f) => f.agentId)).toEqual(["bad"]);
    expect(t.errors).toHaveLength(1);
    expect(t.errors[0]).not.toContain("raw-");
  });
});

function setupWithRecord() {
  const t = setup();
  const record = new Map<string, string>();
  const unreadableRecord = new Set<string>();
  const recordWrites: string[] = [];
  const svc = new AgentToolsTokenService(
    {
      create: async (agentId: string, _l?: string, kind = "runtime") => {
        const raw = `rec-raw-${t.created.length + 1}`;
        t.active.set(raw, { agentId, kind: kind as AgentTokenKind });
        t.created.push({ agentId, kind: kind as AgentTokenKind });
        return { token: {} as never, rawToken: raw };
      },
      validate: async (raw: string) => t.active.get(raw) ?? null,
    },
    {
      getValue: async (agentId: string) => t.env.get(agentId) ?? null,
      patch: async (agentId: string, e: Record<string, string>) => {
        for (const [k, v] of Object.entries(e)) {
          t.env.set(agentId, v);
          t.patches.push({ key: k, secret: true });
        }
      },
    },
    { error: (m: string) => void t.errors.push(m) },
    {
      resolve: async (agentId: string) => {
        if (unreadableRecord.has(agentId)) {
          throw new ApiError(500, "failed to decrypt runtime credentials");
        }
        const v = record.get(agentId);
        return v ? { [TOOLS_TOKEN_ENV_KEY]: v } : {};
      },
      set: async (agentId: string, values: Record<string, string>) => {
        for (const [k, v] of Object.entries(values)) {
          record.set(agentId, v);
          recordWrites.push(k);
        }
        return [];
      },
    },
  );
  return { ...t, svc, record, recordWrites, unreadableRecord };
}

describe("AgentToolsTokenService with the runtime credential record", () => {
  it("mints a new agent's token into the record, never the env bundle", async () => {
    const t = setupWithRecord();
    expect(await t.svc.ensureToolsToken("a1")).toBe("created");
    expect(t.recordWrites).toEqual([TOOLS_TOKEN_ENV_KEY]);
    expect(t.patches).toEqual([]);
    expect(t.env.has("a1")).toBe(false);
    expect(t.active.get(t.record.get("a1") as string)).toEqual({
      agentId: "a1",
      kind: "tools",
    });
    expect(await t.svc.ensureToolsToken("a1")).toBe("unchanged");
    expect(t.created).toHaveLength(1);
  });

  it("keeps a valid bundle-only token (fallback, no rotation)", async () => {
    const t = setupWithRecord();
    t.active.set("bundle-tok", { agentId: "a1", kind: "tools" });
    t.env.set("a1", "bundle-tok");
    expect(await t.svc.ensureToolsToken("a1")).toBe("unchanged");
    expect(t.created).toHaveLength(0);
    expect(t.recordWrites).toEqual([]);
  });

  it("reads the record before the bundle", async () => {
    const t = setupWithRecord();
    t.active.set("record-tok", { agentId: "a1", kind: "tools" });
    t.record.set("a1", "record-tok");
    // A stale bundle copy does not trigger a rotation.
    t.env.set("a1", "stale-bundle-tok");
    expect(await t.svc.ensureToolsToken("a1")).toBe("unchanged");
    expect(t.created).toHaveLength(0);
  });

  it("rotates a revoked token into the record", async () => {
    const t = setupWithRecord();
    t.active.set("bundle-tok", { agentId: "a1", kind: "tools" });
    t.env.set("a1", "bundle-tok");
    t.active.clear();
    expect(await t.svc.ensureToolsToken("a1")).toBe("created");
    expect(t.recordWrites).toEqual([TOOLS_TOKEN_ENV_KEY]);
    expect(t.patches).toEqual([]);
    expect(t.record.get("a1")).not.toBe("bundle-tok");
  });

  it("does not mint over a record that cannot be decrypted", async () => {
    const t = setupWithRecord();
    t.unreadableRecord.add("a1");
    await expect(t.svc.ensureToolsToken("a1")).rejects.toBeInstanceOf(ApiError);
    expect(t.created).toHaveLength(0);
    expect(t.recordWrites).toEqual([]);
  });
});
