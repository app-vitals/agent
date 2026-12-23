/**
 * admin/src/admin-ui-mcp-servers.smoke.test.ts
 * Smoke tests for the MCP Servers card routes via app.request(), using an
 * in-memory service built on the real validation and masking.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import {
  type AgentMcpServerView,
  type CreateAgentMcpServerInput,
  type UpdateAgentMcpServerInput,
  validateMcpServerInput,
} from "./agent-mcp-server-contract.ts";
import { ConflictError, NotFoundError } from "./errors.ts";

const SECRET = "s3cr3t-value-do-not-render";
const OTHER_SECRET = "another-s3cr3t-value";

/** Keeps the real credential values only to assert replace vs keep. */
function fakeService() {
  const rows = new Map<string, AgentMcpServerView>();
  const stored = new Map<string, Record<string, string>>();
  const updates: UpdateAgentMcpServerInput[] = [];
  let n = 0;
  const service = {
    list: async () => [...rows.values()],
    create: async (_agent: string, input: CreateAgentMcpServerInput) => {
      const v = validateMcpServerInput(input);
      if ([...rows.values()].some((r) => r.name === v.name)) {
        throw new ConflictError(
          `agent already has an MCP server named ${v.name}`,
        );
      }
      const id = `srv-${++n}`;
      const row: AgentMcpServerView = {
        id,
        agentId: AGENT_ID,
        name: v.name,
        transport: v.transport,
        command: v.command,
        args: v.args,
        url: v.url,
        toolAllowlist: v.toolAllowlist,
        enabled: v.enabled,
        credentialKeys: Object.keys(v.credentials),
        authorizedBy: null,
        identityLabel: v.identityLabel,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      rows.set(id, row);
      stored.set(id, v.credentials);
      return row;
    },
    update: async (
      _agent: string,
      id: string,
      input: UpdateAgentMcpServerInput,
    ) => {
      const cur = rows.get(id);
      if (!cur) throw new NotFoundError("MCP server not found");
      updates.push(input);
      const v = validateMcpServerInput({
        name: input.name ?? cur.name,
        transport: input.transport ?? cur.transport,
        command: input.command !== undefined ? input.command : cur.command,
        args: input.args ?? cur.args,
        url: input.url !== undefined ? input.url : cur.url,
        toolAllowlist: input.toolAllowlist ?? cur.toolAllowlist,
        enabled: input.enabled ?? cur.enabled,
        credentials: input.credentials ?? {},
      });
      const next: AgentMcpServerView = {
        ...cur,
        ...v,
        credentialKeys:
          input.credentials !== undefined
            ? Object.keys(v.credentials)
            : cur.credentialKeys,
      };
      if (input.credentials !== undefined) stored.set(id, v.credentials);
      rows.set(id, next);
      return next;
    },
    delete: async (_agent: string, id: string) => rows.delete(id),
  };
  return { service, rows, stored, updates };
}

let cookie: string;
beforeAll(async () => {
  cookie = await makeSessionCookie();
});

const post = (fields: Record<string, string>) => ({
  method: "POST",
  body: new URLSearchParams(fields).toString(),
  headers: {
    "Content-Type": "application/x-www-form-urlencoded",
    Cookie: `admin_session=${cookie}`,
  },
});
const base = `/admin/agents/${AGENT_ID}/mcp-servers`;

function setup() {
  const fake = fakeService();
  const app = createAdminUIApp(
    makeMockDeps({ agentMcpServerService: fake.service }),
  );
  const page = async () => {
    const res = await app.request(`/admin/agents/${AGENT_ID}/integrations`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    return { res, html: await res.text() };
  };
  return { ...fake, app, page };
}

describe("admin UI: MCP servers", () => {
  it("adds a stdio server and lists it masked", async () => {
    const { app, rows, stored, page } = setup();
    const res = await app.request(
      base,
      post({
        name: "docs",
        transport: "stdio",
        command: "npx",
        args: "-y\ndocs-server",
        toolAllowlist: "search, fetch",
        credentials: `API_KEY=${SECRET}`,
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).not.toContain("error=");
    const row = [...rows.values()][0];
    expect(row).toMatchObject({
      name: "docs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "docs-server"],
      toolAllowlist: ["search", "fetch"],
    });
    expect([...stored.values()][0]).toEqual({ API_KEY: SECRET });
    const { html } = await page();
    expect(html).toContain('data-mcp-server="docs"');
    expect(html).toContain("API_KEY: ***");
    expect(html).not.toContain(SECRET);
  });

  it("shows each server's reported state and updates after a new report", async () => {
    const { app, rows, page } = setup();
    await app.request(
      base,
      post({
        name: "docs",
        transport: "stdio",
        command: "npx",
        toolAllowlist: "",
        credentials: `API_KEY=${SECRET}`,
      }),
    );
    const row = [...rows.values()][0] as AgentMcpServerView;
    const reportedAt = new Date("2026-01-01T00:00:00Z");
    row.backendStatus = {
      state: "zero_tools",
      tools: ["search", "fetch"],
      reportedAt,
    };
    let { html } = await page();
    expect(html).toContain('data-backend-state="zero_tools"');
    expect(html).toContain("connected, 2 tools");
    expect(html).toContain("no tools exposed: the allowlist is blank");
    expect(html).not.toContain(SECRET);
    // The next report (after a config sync) replaces it.
    row.backendStatus = { state: "failed", tools: [], reportedAt };
    ({ html } = await page());
    expect(html).toContain('data-backend-state="failed"');
    expect(html).toContain("failed to connect");
  });

  it("adds an http server and lists it masked", async () => {
    const { app, rows, page } = setup();
    const res = await app.request(
      base,
      post({
        name: "remote",
        transport: "http",
        url: "https://mcp.example.com/mcp",
        credentials: `Authorization=Bearer ${SECRET}`,
      }),
    );
    expect(res.status).toBe(302);
    expect([...rows.values()][0]).toMatchObject({
      transport: "http",
      credentialKeys: ["Authorization"],
    });
    const { html } = await page();
    expect(html).toContain("https://mcp.example.com/mcp");
    expect(html).toContain("Authorization: ***");
    expect(html).not.toContain(SECRET);
  });

  it("surfaces a validation error without echoing credential values", async () => {
    const { app } = setup();
    const res = await app.request(
      base,
      post({
        name: "bad",
        transport: "stdio",
        credentials: `API_KEY=${SECRET}`,
      }),
    );
    expect(res.status).toBe(302);
    const loc = res.headers.get("location") ?? "";
    expect(loc).toContain("error=");
    expect(decodeURIComponent(loc)).toContain("command is required");
    expect(loc).not.toContain(SECRET);
  });

  it("a malformed credentials line is rejected without echoing it", async () => {
    const { app, rows } = setup();
    const res = await app.request(
      base,
      post({
        name: "x",
        transport: "http",
        url: "https://a.test",
        credentials: SECRET,
      }),
    );
    const loc = res.headers.get("location") ?? "";
    expect(loc).toContain("error=");
    expect(loc).not.toContain(SECRET);
    expect(rows.size).toBe(0);
  });

  it("a duplicate name redirects with the conflict message", async () => {
    const { app } = setup();
    const f = { name: "dup", transport: "http", url: "https://a.test" };
    await app.request(base, post(f));
    const res = await app.request(base, post(f));
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain(
      "already has an MCP server",
    );
  });

  async function seeded() {
    const s = setup();
    await s.app.request(
      base,
      post({
        name: "docs",
        transport: "stdio",
        command: "npx",
        credentials: `API_KEY=${SECRET}`,
      }),
    );
    const id = [...s.rows.keys()][0] as string;
    return { ...s, id };
  }

  it("edit with blank credentials keeps the stored value", async () => {
    const { app, stored, updates, rows, id } = await seeded();
    const res = await app.request(
      `${base}/${id}/update`,
      post({ name: "docs", command: "node", args: "a.js", credentials: "" }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).not.toContain("error=");
    expect(rows.get(id)?.command).toBe("node");
    expect(updates[0]).not.toHaveProperty("credentials");
    expect(stored.get(id)).toEqual({ API_KEY: SECRET });
  });

  it("edit with credentials replaces the whole set", async () => {
    const { app, stored, rows, id } = await seeded();
    await app.request(
      `${base}/${id}/update`,
      post({
        name: "docs",
        command: "npx",
        credentials: `TOKEN=${OTHER_SECRET}`,
      }),
    );
    expect(stored.get(id)).toEqual({ TOKEN: OTHER_SECRET });
    expect(rows.get(id)?.credentialKeys).toEqual(["TOKEN"]);
  });

  it("toggle flips enabled, delete removes the row", async () => {
    const { app, rows, id, page } = await seeded();
    await app.request(`${base}/${id}/toggle`, post({ enabled: "false" }));
    expect(rows.get(id)?.enabled).toBe(false);
    expect((await page()).html).toContain("disabled");
    await app.request(`${base}/${id}/toggle`, post({ enabled: "true" }));
    expect(rows.get(id)?.enabled).toBe(true);
    const res = await app.request(`${base}/${id}/delete`, post({}));
    expect(res.status).toBe(302);
    expect(rows.size).toBe(0);
    expect((await page()).html).toContain("No MCP servers.");
  });

  it("updating an unknown server redirects with not found", async () => {
    const { app } = setup();
    const res = await app.request(
      `${base}/nope/update`,
      post({ name: "x", command: "c" }),
    );
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain(
      "not found",
    );
  });

  it("without the service the card is hidden and routes 404", async () => {
    const app = createAdminUIApp(makeMockDeps());
    const res = await app.request(`/admin/agents/${AGENT_ID}/integrations`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(await res.text()).not.toContain("mcp-servers-card");
    const add = await app.request(base, post({ name: "x" }));
    expect(add.status).toBe(404);
  });
});
