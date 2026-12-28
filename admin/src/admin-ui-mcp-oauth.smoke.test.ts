/**
 * admin/src/admin-ui-mcp-oauth.smoke.test.ts
 * Route tests for the MCP OAuth connect UI (mcp-oauth 1.3) via app.request():
 * each probe branch, Connect/callback/disconnect, and write-only secrets.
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
  validateMcpServerInput,
} from "./agent-mcp-server-contract.ts";
import { ApiError } from "./errors.ts";
import type { McpProbeResult } from "./mcp-oauth-connect.ts";

const CLIENT_SECRET = "client-secret-do-not-render";
const TOKEN = "pasted-token-do-not-render";
const APP = "https://admin.example.test";

let cookie: string;
beforeAll(async () => {
  cookie = await makeSessionCookie();
});

const base = `/admin/agents/${AGENT_ID}/mcp-servers`;
const post = (fields: Record<string, string>) => ({
  method: "POST",
  body: new URLSearchParams(fields).toString(),
  headers: {
    "Content-Type": "application/x-www-form-urlencoded",
    Cookie: `admin_session=${cookie}`,
  },
});
const get = () => ({ headers: { Cookie: `admin_session=${cookie}` } });

function setup(probe: McpProbeResult | Error) {
  const rows = new Map<string, AgentMcpServerView>();
  const stored = new Map<string, Record<string, string>>();
  const authorized: string[] = [];
  const statuses = new Map<
    string,
    "pending" | "connected" | "reconnect_needed"
  >();
  const calls: { fn: string; args: unknown[] }[] = [];
  let n = 0;
  const servers = {
    list: async () => [...rows.values()],
    create: async (
      _a: string,
      input: CreateAgentMcpServerInput,
      by?: string | null,
    ) => {
      const v = validateMcpServerInput(input);
      const row: AgentMcpServerView = {
        id: `srv-${++n}`,
        agentId: AGENT_ID,
        name: v.name,
        transport: v.transport,
        command: v.command,
        args: v.args,
        url: v.url,
        toolAllowlist: v.toolAllowlist,
        enabled: v.enabled,
        credentialKeys: Object.keys(v.credentials),
        authorizedBy: by ?? null,
        identityLabel: v.identityLabel,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      rows.set(row.id, row);
      stored.set(row.id, v.credentials);
      return row;
    },
    update: async (
      _a: string,
      id: string,
      input: { identityLabel?: string | null },
    ) => {
      const cur = rows.get(id) as AgentMcpServerView;
      const next = { ...cur, identityLabel: input.identityLabel ?? null };
      rows.set(id, next);
      return next;
    },
    delete: async (_a: string, id: string) => rows.delete(id),
    markAuthorized: async (_a: string, id: string, by: string) => {
      authorized.push(`${id}:${by}`);
      const cur = rows.get(id);
      if (cur) rows.set(id, { ...cur, authorizedBy: by });
    },
  };
  const oauth = {
    redirectUri: (a: string, s: string) =>
      `${APP}/admin/agents/${a}/mcp-servers/${s}/oauth/callback`,
    probe: async (url: string) => {
      calls.push({ fn: "probe", args: [url] });
      if (probe instanceof Error) throw probe;
      return probe;
    },
    start: async (a: string, s: string, input: unknown) => {
      calls.push({ fn: "start", args: [a, s, input] });
      return {
        authorizationUrl: "https://auth.example.test/authorize?state=st",
        expiresAt: new Date(),
      };
    },
    callback: async (
      a: string,
      s: string,
      p: URLSearchParams,
      completer?: unknown,
    ) => {
      calls.push({ fn: "callback", args: [a, s, p.get("state"), completer] });
      if (p.get("error")) throw new ApiError(400, "authorization was denied");
      statuses.set(s, "connected");
      return {
        serverId: s,
        status: "connected" as const,
        scopes: [],
        expiresAt: null,
      };
    },
    disconnect: async (a: string, s: string) => {
      calls.push({ fn: "disconnect", args: [a, s] });
      statuses.delete(s);
      return { disconnected: true as const, revoked: true, revokeError: null };
    },
  };
  const app = createAdminUIApp(
    makeMockDeps({
      agentMcpServerService: servers,
      mcpServerAuthorizer: servers,
      mcpOAuthConnectService: oauth,
      mcpOAuthStore: {
        getConnection: async (id: string) =>
          statuses.has(id) ? ({ status: statuses.get(id) } as never) : null,
      },
    }),
  );
  const page = async (query = "") => {
    const res = await app.request(
      `/admin/agents/${AGENT_ID}/integrations${query}`,
      get(),
    );
    return { res, html: await res.text() };
  };
  return { app, rows, stored, authorized, statuses, calls, page };
}

const probeResult = (authType: McpProbeResult["authType"]): McpProbeResult => ({
  authType,
  issuer: authType === "oauth" ? "https://auth.example.test" : null,
  scopes: [],
  supportsAutoRegistration: false,
});

const toQuery = (loc: string) => loc.slice(loc.indexOf("?"));

describe("admin UI: MCP probe branches", () => {
  it("oauth: creates the server and shows Connect with the exact callback URL", async () => {
    const t = setup(probeResult("oauth"));
    const res = await t.app.request(
      `${base}/probe`,
      post({ name: "docs", url: "https://mcp.example.com/mcp" }),
    );
    expect(res.status).toBe(302);
    const loc = res.headers.get("location") ?? "";
    expect(loc).toContain("mcpProbe=oauth");
    expect(t.rows.size).toBe(1);
    const id = [...t.rows.keys()][0] as string;
    const { html } = await t.page(toQuery(loc));
    expect(html).toContain('data-probe="oauth"');
    expect(html).toContain(
      `${APP}/admin/agents/${AGENT_ID}/mcp-servers/${id}/oauth/callback`,
    );
    expect(html).toContain(`${base}/${id}/oauth/start`);
    expect(html).toContain('name="clientSecret" type="password"');
  });

  it("header: masked token form, no server created yet", async () => {
    const t = setup(probeResult("header"));
    const res = await t.app.request(
      `${base}/probe`,
      post({ name: "docs", url: "https://mcp.example.com/mcp" }),
    );
    const loc = res.headers.get("location") ?? "";
    expect(loc).toContain("mcpProbe=header");
    expect(t.rows.size).toBe(0);
    const { html } = await t.page(toQuery(loc));
    expect(html).toContain('data-probe="header"');
    expect(html).toMatch(/name="headerToken" type="password"/);
    expect(html).not.toContain("data-callback-url");
  });

  it("none: plain save form", async () => {
    const t = setup(probeResult("none"));
    const res = await t.app.request(
      `${base}/probe`,
      post({ name: "docs", url: "https://mcp.example.com/mcp" }),
    );
    expect(t.rows.size).toBe(0);
    const { html } = await t.page(toQuery(res.headers.get("location") ?? ""));
    expect(html).toContain('data-probe="none"');
    expect(html).not.toContain('name="headerToken"');
  });

  it("a probe failure redirects with the safe message", async () => {
    const t = setup(new ApiError(422, "server URL is not allowed"));
    const res = await t.app.request(
      `${base}/probe`,
      post({ name: "docs", url: "http://10.0.0.1/mcp" }),
    );
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain(
      "server URL is not allowed",
    );
    expect(t.rows.size).toBe(0);
  });

  it("requires name and url", async () => {
    const t = setup(probeResult("none"));
    const res = await t.app.request(`${base}/probe`, post({ name: "x" }));
    expect(res.headers.get("location")).toContain("error=");
    expect(t.calls).toHaveLength(0);
  });
});

describe("admin UI: header token masking", () => {
  it("stores the pasted token as a Bearer header and never renders it", async () => {
    const t = setup(probeResult("header"));
    const res = await t.app.request(
      base,
      post({
        transport: "http",
        name: "docs",
        url: "https://mcp.example.com/mcp",
        headerName: "Authorization",
        headerToken: TOKEN,
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location") ?? "").not.toContain(TOKEN);
    expect([...t.stored.values()][0]).toEqual({
      Authorization: `Bearer ${TOKEN}`,
    });
    const { html } = await t.page();
    expect(html).toContain("Authorization: ***");
    expect(html).not.toContain(TOKEN);
  });
});

describe("admin UI: MCP OAuth connect", () => {
  async function withServer() {
    const t = setup(probeResult("oauth"));
    await t.app.request(
      `${base}/probe`,
      post({ name: "docs", url: "https://mcp.example.com/mcp" }),
    );
    return { ...t, id: [...t.rows.keys()][0] as string };
  }

  it("start redirects to the provider and passes the secret only to the service", async () => {
    const t = await withServer();
    const res = await t.app.request(
      `${base}/${t.id}/oauth/start`,
      post({
        clientId: "cid",
        clientSecret: CLIENT_SECRET,
        identityLabel: "docs-bot",
      }),
    );
    expect(res.status).toBe(302);
    const loc = res.headers.get("location") ?? "";
    expect(loc).toBe("https://auth.example.test/authorize?state=st");
    expect(loc).not.toContain(CLIENT_SECRET);
    const start = t.calls.find((c) => c.fn === "start");
    expect(start?.args[2]).toMatchObject({
      clientId: "cid",
      clientSecret: CLIENT_SECRET,
      createdBy: expect.any(String),
    });
    expect(t.rows.get(t.id)?.identityLabel).toBe("docs-bot");
    expect((await t.page()).html).not.toContain(CLIENT_SECRET);
  });

  it("start without a client ID drops any secret", async () => {
    const t = await withServer();
    await t.app.request(
      `${base}/${t.id}/oauth/start`,
      post({ clientSecret: CLIENT_SECRET }),
    );
    const start = t.calls.find((c) => c.fn === "start");
    expect(start?.args[2]).toMatchObject({
      clientId: null,
      clientSecret: null,
    });
  });

  it("callback completes the flow, records the authorizer and flashes", async () => {
    const t = await withServer();
    const res = await t.app.request(
      `${base}/${t.id}/oauth/callback?code=c&state=st&iss=x`,
      get(),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `/admin/agents/${AGENT_ID}/integrations?success=mcp_connected`,
    );
    expect(t.authorized).toHaveLength(1);
    // The completing identity is the signed-in user, as createdBy is at start.
    const callback = t.calls.find((c) => c.fn === "callback");
    expect(callback?.args[3]).toMatchObject({ email: expect.any(String) });
    const { html } = await t.page("?success=mcp_connected");
    expect(html).toContain("MCP server connected.");
    expect(html).toContain('data-oauth-status="connected"');
    expect(html).toContain("authorized by");
  });

  it("the shared CIMD callback forwards to the server's callback with the query", async () => {
    const t = await withServer();
    const query = `?code=c&state=rnd.${AGENT_ID}.${t.id}&iss=https%3A%2F%2Fauth.example.test`;
    const res = await t.app.request(`/admin/mcp-oauth/callback${query}`, get());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `${base}/${t.id}/oauth/callback${query}`,
    );
    // It decides nothing: the per-server route does every check.
    expect(t.calls.some((c) => c.fn === "callback")).toBe(false);
    expect(t.authorized).toHaveLength(0);
  });

  it("the shared CIMD callback keeps the target on this origin", async () => {
    const t = await withServer();
    const state = encodeURIComponent("rnd.//evil/x.srv?y#z");
    const res = await t.app.request(
      `/admin/mcp-oauth/callback?state=${state}`,
      get(),
    );
    expect(res.headers.get("location")).toBe(
      `/admin/agents/%2F%2Fevil%2Fx/mcp-servers/srv%3Fy%23z/oauth/callback?state=${state}`,
    );
  });

  it.each(["", "?code=c", "?code=c&state=unparseable", "?state=a.b.c.d"])(
    "the shared CIMD callback sends %p to the agents page",
    async (query) => {
      const t = await withServer();
      const res = await t.app.request(
        `/admin/mcp-oauth/callback${query}`,
        get(),
      );
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/admin/agents");
    },
  );

  it("the shared CIMD callback needs a session", async () => {
    const t = await withServer();
    const res = await t.app.request(
      `/admin/mcp-oauth/callback?code=c&state=rnd.${AGENT_ID}.${t.id}`,
      { headers: { Accept: "text/html" } },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toStartWith("/admin/login");
  });

  it("callback failure redirects with the message and no code", async () => {
    const t = await withServer();
    const res = await t.app.request(
      `${base}/${t.id}/oauth/callback?error=access_denied&state=st`,
      get(),
    );
    const loc = res.headers.get("location") ?? "";
    expect(decodeURIComponent(loc)).toContain("authorization was denied");
    expect(t.authorized).toHaveLength(0);
  });

  it("shows needs reconnect and disconnect clears the badge", async () => {
    const t = await withServer();
    t.statuses.set(t.id, "reconnect_needed");
    const { html } = await t.page();
    expect(html).toContain("needs reconnect");
    const res = await t.app.request(
      `${base}/${t.id}/oauth/disconnect`,
      post({}),
    );
    expect(res.headers.get("location")).toContain("success=mcp_disconnected");
    expect((await t.page()).html).not.toContain("needs reconnect");
  });

  it("answers 404 when OAuth is not configured", async () => {
    const app = createAdminUIApp(
      makeMockDeps({
        agentMcpServerService: {
          list: async () => [],
          create: async () => ({}) as never,
          update: async () => ({}) as never,
          delete: async () => true,
        },
      }),
    );
    const res = await app.request(
      `${base}/probe`,
      post({ name: "a", url: "https://a.test" }),
    );
    expect(res.status).toBe(404);
  });
});

describe("admin UI: agent MCP card states and labels (CFGUX-10.4)", () => {
  const seed = (
    t: ReturnType<typeof setup>,
    id: string,
    name: string,
    source: "template" | "custom",
    authType: "none" | "header" | "oauth" = "oauth",
  ) =>
    t.rows.set(id, {
      id,
      agentId: AGENT_ID,
      name,
      transport: "http",
      command: null,
      args: [],
      url: `https://${name}.example.test/mcp`,
      toolAllowlist: [],
      enabled: true,
      credentialKeys: [],
      authorizedBy: null,
      identityLabel: null,
      source,
      authType,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

  it("a template-seeded OAuth server is not connected with Connect ready, and starts the flow", async () => {
    const t = setup(probeResult("oauth"));
    seed(t, "tpl-1", "tpl", "template");
    const { html } = await t.page();
    expect(html).toContain('data-oauth-status="not_connected"');
    expect(html).toContain("data-connect-ready");
    expect(html).toContain(`${base}/tpl-1/oauth/start`);
    expect(html).toContain('data-source="template"');

    const start = await t.app.request(
      `${base}/tpl-1/oauth/start`,
      post({ clientId: "", identityLabel: "" }),
    );
    expect(start.status).toBe(302);
    expect(start.headers.get("location")).toContain(
      "https://auth.example.test/authorize",
    );
    expect(t.calls.some((c) => c.fn === "start")).toBe(true);
  });

  it("connected and custom: no not-connected state, Custom label", async () => {
    const t = setup(probeResult("oauth"));
    seed(t, "tpl-1", "tpl", "template");
    seed(t, "cus-1", "cus", "custom");
    t.statuses.set("tpl-1", "connected");
    const { html } = await t.page();
    expect(html).toContain('data-oauth-status="connected"');
    expect(html).toContain('data-source="custom"');
    expect(html).toContain('data-source="template"');
    // Only the custom oauth row (no connection) reads not connected.
    expect(html.split('data-oauth-status="not_connected"').length - 1).toBe(1);
    expect(html).not.toContain(CLIENT_SECRET);
  });

  it("a credential-less http server with authType none or header is never not connected", async () => {
    const t = setup(probeResult("oauth"));
    seed(t, "non-1", "plain", "template", "none");
    seed(t, "hdr-1", "hdr", "custom", "header");
    const { html } = await t.page();
    expect(html).toContain('data-mcp-server="plain"');
    expect(html).toContain('data-mcp-server="hdr"');
    expect(html).not.toContain("not_connected");
    expect(html).not.toContain("data-connect-ready");
  });
});
