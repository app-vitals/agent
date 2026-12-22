/**
 * admin/src/agent-mcp-servers.unit.test.ts
 * Validation, masking and at-rest encryption of the per-agent MCP servers
 * resource. No DB: the service runs over an in-memory Prisma double.
 */

import { describe, expect, it } from "bun:test";
import {
  MAX_REPORTED_MCP_TOOLS,
  serializeAgentMcpServer,
  toAgentMcpServerView,
  validateMcpServerInput,
  validateMcpServerStatusReport,
} from "./agent-mcp-server-contract.ts";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const SECRET = "sk-test-super-secret-value";

const stdio = {
  name: "files",
  transport: "stdio" as const,
  command: "mcp-files",
  args: ["--root", "/work"],
};
const http = {
  name: "search",
  transport: "http" as const,
  url: "https://mcp.example.com/rpc",
};

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected a throw");
}

describe("validateMcpServerInput", () => {
  it("accepts a stdio server and applies defaults", () => {
    expect(validateMcpServerInput(stdio)).toEqual({
      name: "files",
      transport: "stdio",
      command: "mcp-files",
      args: ["--root", "/work"],
      url: null,
      toolAllowlist: [],
      enabled: true,
      credentials: {},
      identityLabel: null,
    });
  });

  it("accepts an http server", () => {
    const v = validateMcpServerInput({
      ...http,
      toolAllowlist: ["a", "b", "a"],
      enabled: false,
    });
    expect(v.transport).toBe("http");
    expect(v.url).toBe("https://mcp.example.com/rpc");
    expect(v.command).toBeNull();
    expect(v.args).toEqual([]);
    expect(v.toolAllowlist).toEqual(["a", "b"]);
    expect(v.enabled).toBe(false);
  });

  it.each([
    ["empty name", { ...stdio, name: " " }],
    ["name with spaces", { ...stdio, name: "my server" }],
    ["name with a slash", { ...stdio, name: "a/b" }],
    ["unknown transport", { ...stdio, transport: "sse" }],
    ["stdio without command", { ...stdio, command: undefined }],
    ["stdio with a url", { ...stdio, url: "https://x.example.com" }],
    ["http without url", { ...http, url: undefined }],
    ["http with a command", { ...http, command: "x" }],
    ["http with args", { ...http, args: ["x"] }],
    ["non-http url", { ...http, url: "file:///etc/passwd" }],
    ["malformed url", { ...http, url: "not a url" }],
    ["empty allowlist entry", { ...stdio, toolAllowlist: [""] }],
    ["empty credential name", { ...stdio, credentials: { "": "v" } }],
    ["credential name with =", { ...stdio, credentials: { "A=B": "v" } }],
  ])("rejects %s with 422", (_label, input) => {
    expect(() => validateMcpServerInput(input as never)).toThrow(
      UnprocessableEntityError,
    );
  });

  it("rejects url credentials embedded in the url without echoing them", () => {
    const msg = messageOf(() =>
      validateMcpServerInput({
        ...http,
        url: `https://user:${SECRET}@mcp.example.com`,
      }),
    );
    expect(msg).not.toContain(SECRET);
  });

  it("never puts a credential value in a validation message", () => {
    const msg = messageOf(() =>
      validateMcpServerInput({
        ...stdio,
        command: undefined,
        credentials: { API_KEY: SECRET },
      }),
    );
    expect(msg).not.toContain(SECRET);
  });

  it("rejects non-string credential values without echoing them", () => {
    const msg = messageOf(() =>
      validateMcpServerInput({
        ...stdio,
        credentials: { API_KEY: { nested: SECRET } as never },
      }),
    );
    expect(msg).not.toContain(SECRET);
  });
});

describe("masking", () => {
  const row = {
    id: "m1",
    agentId: "a1",
    name: "files",
    transport: "stdio",
    command: "mcp-files",
    args: ["--root"],
    url: null,
    toolAllowlist: ["read"],
    enabled: true,
    credentialsEncrypted: "ciphertext-not-for-reads",
    credentialKeys: ["API_KEY", "TOKEN"],
    authorizedBy: "owner@example.com",
    identityLabel: "docs-bot",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
  };

  it("masks every credential value and never exposes ciphertext", () => {
    const wire = serializeAgentMcpServer(toAgentMcpServerView(row));
    expect(wire.credentials).toEqual({ API_KEY: "***", TOKEN: "***" });
    expect(JSON.stringify(wire)).not.toContain("ciphertext");
    expect(wire.createdAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it.each([
    ["oauth", "oauth"],
    ["none", "none"],
    ["header", "header"],
    [undefined, "header"],
    ["bogus", "header"],
  ] as const)("maps row authType %p to view authType %p", (input, expected) => {
    const view = toAgentMcpServerView({ ...row, authType: input });
    expect(view.authType).toBe(expected);
  });
});

describe("backend status (MCP setup UX 2.1)", () => {
  const row = {
    id: "m1",
    agentId: "a1",
    name: "files",
    transport: "stdio",
    command: "mcp-files",
    args: [],
    url: null,
    toolAllowlist: ["read"],
    enabled: true,
    credentialsEncrypted: "ciphertext-not-for-reads",
    credentialKeys: ["API_KEY"],
    authorizedBy: null,
    identityLabel: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
  };
  const reportedAt = new Date("2026-01-03T00:00:00Z");

  it("carries the reported state and tools on the view and the wire", () => {
    const view = toAgentMcpServerView({
      ...row,
      backendStatus: {
        state: "connected",
        tools: ["read", "write"],
        reportedAt,
      },
    });
    expect(view.backendStatus).toEqual({
      state: "connected",
      tools: ["read", "write"],
      reportedAt,
    });
    const wire = serializeAgentMcpServer(view);
    expect(wire.backendStatus).toEqual({
      state: "connected",
      tools: ["read", "write"],
      reportedAt: "2026-01-03T00:00:00.000Z",
    });
    expect(JSON.stringify(wire)).not.toContain("ciphertext");
  });

  it("is null when never reported, for a disabled server, or an unknown state", () => {
    expect(toAgentMcpServerView(row).backendStatus).toBeNull();
    expect(
      serializeAgentMcpServer(toAgentMcpServerView(row)).backendStatus,
    ).toBeNull();
    const status = { state: "connected", tools: ["read"], reportedAt };
    expect(
      toAgentMcpServerView({ ...row, enabled: false, backendStatus: status })
        .backendStatus,
    ).toBeNull();
    expect(
      toAgentMcpServerView({
        ...row,
        backendStatus: { ...status, state: "bogus" },
      }).backendStatus,
    ).toBeNull();
  });

  it("validates a report: well-formed unique tool names, capped; first name wins", () => {
    const tools = Array.from(
      { length: MAX_REPORTED_MCP_TOOLS + 3 },
      (_, i) => `t${i}`,
    );
    expect(
      validateMcpServerStatusReport([
        {
          name: "files",
          state: "connected",
          tools: ["read", "read", "bad name", "[REDACTED]", "a.b-c_d"],
        },
        { name: "down", state: "failed", tools: ["ignored"] },
        { name: "files", state: "failed", tools: [] },
        { name: "big", state: "zero_tools", tools },
      ]),
    ).toEqual([
      { name: "files", state: "connected", tools: ["read", "a.b-c_d"] },
      { name: "down", state: "failed", tools: [] },
      {
        name: "big",
        state: "zero_tools",
        tools: tools.slice(0, MAX_REPORTED_MCP_TOOLS),
      },
    ]);
  });

  it("rejects a report with an unknown state or an invalid name (422)", () => {
    expect(() =>
      validateMcpServerStatusReport([
        { name: "files", state: "bogus" as never, tools: [] },
      ]),
    ).toThrow(UnprocessableEntityError);
    expect(() =>
      validateMcpServerStatusReport([
        { name: "bad name", state: "failed", tools: [] },
      ]),
    ).toThrow(UnprocessableEntityError);
  });
});

/** In-memory double for the slice of PrismaClient the service uses. */
function fakePrisma() {
  const rows: Record<string, unknown>[] = [];
  let seq = 0;
  return {
    rows,
    agent: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === "a1" ? { id: "a1" } : null,
    },
    agentMcpServer: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `m${++seq}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        rows.push(row);
        return row;
      },
      findMany: async () => rows,
      findFirst: async ({ where }: { where: { id: string } }) =>
        rows.find((r) => r.id === where.id) ?? null,
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const row = rows.find((r) => r.id === where.id);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
  };
}

describe("AgentMcpServerService", () => {
  it("encrypts credentials at rest and returns only masked views", async () => {
    const prisma = fakePrisma();
    const svc = new AgentMcpServerService(
      prisma as never,
      makeTokenCrypto(KEY),
    );
    const view = await svc.create("a1", {
      ...stdio,
      credentials: { API_KEY: SECRET },
    });
    expect(view.credentialKeys).toEqual(["API_KEY"]);
    const stored = JSON.stringify(prisma.rows);
    expect(stored).not.toContain(SECRET);
    expect(JSON.stringify(view)).not.toContain(SECRET);

    const [resolved] = await svc.listResolved("a1");
    expect(resolved?.credentials).toEqual({ API_KEY: SECRET });
  });

  it("answers 422 for an unknown agent", async () => {
    const svc = new AgentMcpServerService(
      fakePrisma() as never,
      makeTokenCrypto(KEY),
    );
    await expect(svc.create("nope", stdio)).rejects.toThrow(
      UnprocessableEntityError,
    );
  });
});

describe("built-in Slack entry in the service", () => {
  const slack = {
    name: "slack",
    transport: "builtin" as const,
    builtin: "slack" as const,
    toolAllowlist: ["post_message"],
  };

  it("rejects an empty or omitted allowlist on create and update", async () => {
    const prisma = fakePrisma();
    const svc = new AgentMcpServerService(
      prisma as never,
      makeTokenCrypto(KEY),
    );
    await expect(
      svc.create("a1", { ...slack, toolAllowlist: [] }),
    ).rejects.toThrow(UnprocessableEntityError);
    await expect(
      svc.create("a1", { ...slack, toolAllowlist: undefined }),
    ).rejects.toThrow(UnprocessableEntityError);
    const created = await svc.create("a1", slack);
    await expect(
      svc.update("a1", created.id, { toolAllowlist: [] }),
    ).rejects.toThrow(UnprocessableEntityError);
  });

  it("an update that omits toolAllowlist keeps an existing empty entry", async () => {
    const prisma = fakePrisma();
    const svc = new AgentMcpServerService(
      prisma as never,
      makeTokenCrypto(KEY),
    );
    const created = await svc.create("a1", slack);
    prisma.rows[0].toolAllowlist = [];
    const view = await svc.update("a1", created.id, { enabled: false });
    expect(view.enabled).toBe(false);
    expect(view.toolAllowlist).toEqual([]);
  });

  it("stores no credential and serializes the settings", async () => {
    const prisma = fakePrisma();
    const svc = new AgentMcpServerService(
      prisma as never,
      makeTokenCrypto(KEY),
    );
    const view = await svc.create("a1", {
      ...slack,
      settings: { denyChannels: ["c01x"], allowBroadcast: true },
    });
    expect(prisma.rows[0]).toMatchObject({
      credentialsEncrypted: null,
      credentialKeys: [],
      builtin: "slack",
    });
    const wire = serializeAgentMcpServer(view);
    expect(wire.builtin).toBe("slack");
    expect(wire.settings).toEqual({
      allowChannels: [],
      denyChannels: ["C01X"],
      allowBroadcast: true,
      rateLimitPerMin: null,
    });
    expect(wire.credentials).toEqual({});
  });

  it("non-builtin reads carry null builtin and settings", () => {
    const wire = serializeAgentMcpServer(
      toAgentMcpServerView({
        id: "m1",
        agentId: "a1",
        name: "files",
        transport: "stdio",
        command: "x",
        args: [],
        url: null,
        toolAllowlist: [],
        enabled: true,
        credentialsEncrypted: null,
        credentialKeys: [],
        authorizedBy: null,
        identityLabel: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    expect(wire.builtin).toBeNull();
    expect(wire.settings).toBeNull();
  });

  it("switching a credentialed entry to builtin clears its credentials", async () => {
    const prisma = fakePrisma();
    const svc = new AgentMcpServerService(
      prisma as never,
      makeTokenCrypto(KEY),
    );
    const created = await svc.create("a1", {
      ...stdio,
      name: "slack",
      credentials: { API_KEY: SECRET },
    });
    expect(prisma.rows[0]?.credentialsEncrypted).not.toBeNull();
    const view = await svc.update("a1", created.id, {
      transport: "builtin",
      builtin: "slack",
      toolAllowlist: ["post_message"],
      command: null,
      args: [],
    });
    expect(prisma.rows[0]).toMatchObject({
      transport: "builtin",
      credentialsEncrypted: null,
      credentialKeys: [],
    });
    expect(view.credentialKeys).toEqual([]);
  });

  it("listResolved returns only the non-secret settings, empty credentials", async () => {
    const prisma = fakePrisma();
    const svc = new AgentMcpServerService(
      prisma as never,
      makeTokenCrypto(KEY),
    );
    await svc.create("a1", { ...slack, settings: { rateLimitPerMin: 7 } });
    const [resolved] = await svc.listResolved("a1");
    expect(resolved).toMatchObject({
      transport: "builtin",
      builtin: "slack",
      credentials: {},
      settings: { rateLimitPerMin: 7 },
    });
  });
});
