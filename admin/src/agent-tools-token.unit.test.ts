import { describe, expect, it } from "bun:test";
import type { AgentTokenKind } from "./agent-tokens.ts";
import {
  AgentToolsTokenService,
  TOOLS_TOKEN_ENV_KEY,
} from "./agent-tools-token.ts";
import { ApiError } from "./errors.ts";

function setup() {
  const active = new Map<string, { agentId: string; kind: AgentTokenKind }>();
  const record = new Map<string, string>();
  const bundle = new Map<string, string>();
  const created: Array<{ agentId: string; kind: AgentTokenKind }> = [];
  const recordWrites: string[] = [];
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
      resolve: async (agentId: string) => {
        if (unreadable.has(agentId)) {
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
    { error: (m: string) => void errors.push(m) },
    {
      getValue: async (agentId: string, key: string) =>
        key === TOOLS_TOKEN_ENV_KEY ? (bundle.get(agentId) ?? null) : null,
    },
  );
  return {
    svc,
    active,
    record,
    bundle,
    created,
    recordWrites,
    errors,
    failFor,
    unreadable,
  };
}

describe("AgentToolsTokenService.ensureToolsToken", () => {
  it("mints a tools token into the record", async () => {
    const t = setup();
    expect(await t.svc.ensureToolsToken("a1")).toBe("created");
    expect(t.created).toEqual([{ agentId: "a1", kind: "tools" }]);
    expect(t.recordWrites).toEqual([TOOLS_TOKEN_ENV_KEY]);
    expect(t.active.get(t.record.get("a1") as string)).toEqual({
      agentId: "a1",
      kind: "tools",
    });
  });

  it("is idempotent", async () => {
    const t = setup();
    await t.svc.ensureToolsToken("a1");
    expect(await t.svc.ensureToolsToken("a1")).toBe("unchanged");
    expect(t.created).toHaveLength(1);
  });

  it("repairs a missing record value", async () => {
    const t = setup();
    await t.svc.ensureToolsToken("a1");
    t.record.delete("a1");
    expect(await t.svc.ensureToolsToken("a1")).toBe("created");
    expect(t.created).toHaveLength(2);
  });

  it("rotates a revoked token into the record", async () => {
    const t = setup();
    await t.svc.ensureToolsToken("a1");
    const first = t.record.get("a1");
    t.active.clear();
    expect(await t.svc.ensureToolsToken("a1")).toBe("created");
    expect(t.record.get("a1")).not.toBe(first);
  });

  it("replaces a stored value that is not this agent's tools token", async () => {
    const t = setup();
    t.active.set("rt", { agentId: "a1", kind: "runtime" });
    t.record.set("a1", "rt");
    expect(await t.svc.ensureToolsToken("a1")).toBe("created");
  });

  it("adopts a valid bundle-only tools token into the record without minting", async () => {
    const t = setup();
    t.active.set("legacy", { agentId: "a1", kind: "tools" });
    t.bundle.set("a1", "legacy");
    expect(await t.svc.ensureToolsToken("a1")).toBe("unchanged");
    expect(t.created).toHaveLength(0);
    expect(t.record.get("a1")).toBe("legacy");
    // Adopted once: the next call reads it from the record.
    expect(await t.svc.ensureToolsToken("a1")).toBe("unchanged");
    expect(t.recordWrites).toEqual([TOOLS_TOKEN_ENV_KEY]);
  });

  it("does not adopt a bundle value that is not this agent's valid tools token", async () => {
    for (const [raw, owner] of [
      ["revoked", null],
      ["foreign", { agentId: "a2", kind: "tools" as const }],
      ["runtime", { agentId: "a1", kind: "runtime" as const }],
    ] as const) {
      const t = setup();
      if (owner) t.active.set(raw, owner);
      t.bundle.set("a1", raw);
      expect(await t.svc.ensureToolsToken("a1")).toBe("created");
      expect(t.record.get("a1")).not.toBe(raw);
    }
  });

  it("does not overwrite a record that cannot be decrypted", async () => {
    const t = setup();
    t.unreadable.add("a1");
    await expect(t.svc.ensureToolsToken("a1")).rejects.toBeInstanceOf(ApiError);
    expect(t.created).toHaveLength(0);
    expect(t.recordWrites).toEqual([]);
  });

  it("ensureAll records an unreadable stored value as failed", async () => {
    const t = setup();
    t.unreadable.add("bad");
    const r = await t.svc.ensureAll([{ id: "bad" }, { id: "a1" }]);
    expect(r.created).toEqual(["a1"]);
    expect(r.failed).toEqual([
      { agentId: "bad", error: "failed to decrypt runtime credentials" },
    ]);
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
