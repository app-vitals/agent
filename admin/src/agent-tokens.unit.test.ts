/**
 * admin/src/agent-tokens.unit.test.ts
 * Unit tests for AgentTokenService kind handling (runtime | tools) against a
 * minimal in-memory Prisma stand-in.
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  type AgentTokenKind,
  AgentTokenService,
  agentTokenKindOf,
  isAgentTokenKind,
} from "./agent-tokens.ts";

interface Row {
  id: string;
  agentId: string;
  token: string;
  label: string | null;
  kind: string;
  createdAt: Date;
  revokedAt: Date | null;
}

function makeService() {
  const rows: Row[] = [];
  const prisma = {
    agent: { findUnique: async () => ({ id: "agent-1" }) },
    agentToken: {
      create: async ({
        data,
      }: {
        data: {
          agentId: string;
          token: string;
          label?: string;
          kind?: string;
        };
      }) => {
        const row: Row = {
          id: `t${rows.length + 1}`,
          agentId: data.agentId,
          token: data.token,
          label: data.label ?? null,
          // Mirrors the column default when kind is omitted.
          kind: data.kind ?? "runtime",
          createdAt: new Date(),
          revokedAt: null,
        };
        rows.push(row);
        return row;
      },
      findUnique: async ({ where }: { where: { token: string } }) =>
        rows.find((r) => r.token === where.token) ?? null,
    },
  } as unknown as PrismaClient;
  return { service: new AgentTokenService(prisma), rows };
}

describe("AgentTokenService kind", () => {
  it("create() defaults to the runtime kind", async () => {
    const { service } = makeService();
    const { token } = await service.create("agent-1", "label");
    expect(token.kind).toBe("runtime");
  });

  it("create() stores an explicit tools kind", async () => {
    const { service } = makeService();
    const { token } = await service.create("agent-1", undefined, "tools");
    expect(token.kind).toBe("tools");
  });

  it("validate() returns the runtime kind for a default token", async () => {
    const { service } = makeService();
    const { rawToken } = await service.create("agent-1");
    expect(await service.validate(rawToken)).toEqual({
      agentId: "agent-1",
      kind: "runtime",
    });
  });

  it("validate() returns the tools kind for a tools token", async () => {
    const { service } = makeService();
    const { rawToken } = await service.create("agent-1", "t", "tools");
    expect(await service.validate(rawToken)).toEqual({
      agentId: "agent-1",
      kind: "tools",
    });
  });

  it("validate() returns null for an unknown token", async () => {
    const { service } = makeService();
    expect(await service.validate("nope")).toBeNull();
  });

  it("create() rejects an unknown kind before writing a row", async () => {
    const { service, rows } = makeService();
    await expect(
      service.create("agent-1", "x", "admin" as AgentTokenKind),
    ).rejects.toThrow("kind must be runtime or tools");
    expect(rows).toHaveLength(0);
  });

  it("validate() fails closed on a stored kind it does not recognize", async () => {
    const { service, rows } = makeService();
    const { rawToken } = await service.create("agent-1");
    (rows[0] as Row).kind = "admin";
    expect(await service.validate(rawToken)).toBeNull();
  });
});

describe("AgentTokenKind helpers", () => {
  it("isAgentTokenKind() accepts only runtime and tools", () => {
    expect(isAgentTokenKind("runtime")).toBe(true);
    expect(isAgentTokenKind("tools")).toBe(true);
    expect(isAgentTokenKind("admin")).toBe(false);
    expect(isAgentTokenKind("")).toBe(false);
    expect(isAgentTokenKind(undefined)).toBe(false);
  });

  it("agentTokenKindOf() keeps known kinds and reports unknown as runtime", () => {
    expect(agentTokenKindOf("tools")).toBe("tools");
    expect(agentTokenKindOf("runtime")).toBe("runtime");
    expect(agentTokenKindOf("bogus")).toBe("runtime");
  });
});
