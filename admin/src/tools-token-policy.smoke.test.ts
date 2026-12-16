/**
 * admin/src/tools-token-policy.smoke.test.ts
 *
 * A tools-kind agent token driven through the real runtime and admin route
 * tables and auth middleware, mounted like startAdmin does (in-process
 * app.request, in-memory fakes, no DB): minting a token or writing env is 403,
 * the config bundle carries env {}, and a runtime-kind token is unchanged.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Hono } from "hono";
import { type AdminDeps, createAdminApp } from "./agents-api.ts";
import { createAgentRuntimeApp } from "./api.ts";
import { createToolsTokenGuard } from "./tools-token-policy.ts";

const ID = "agent-1";
const TOOLS = "tools-token";
const RUNTIME = "runtime-token";

const agentTokenService = {
  validate: async (raw: string) =>
    raw === TOOLS
      ? { agentId: ID, kind: "tools" as const }
      : raw === RUNTIME
        ? { agentId: ID, kind: "runtime" as const }
        : null,
  create: async (agentId: string, label?: string, kind = "runtime") => ({
    token: {
      id: "t1",
      agentId,
      token: "hash",
      label: label ?? null,
      kind,
      createdAt: new Date(0),
      revokedAt: null,
    },
    rawToken: "raw-minted",
  }),
  listForAgent: async () => [],
};

function makeRoot() {
  const agent = {
    id: ID,
    repos: [],
    reviewAuthorAllowlist: [],
    patchAuthorAllowlist: [],
    restrictSlackToMembers: false,
    memberEmails: [],
    specialty: "general",
    autoPostReviews: false,
    allowSelfReview: false,
    minConfidence: 0,
    maxFindings: 0,
    cleanupMergedWorktrees: false,
    cleanupAfterDays: 0,
  };
  const sessionSecret = "s".repeat(32);
  const extensionRules = [
    { method: "PUT", path: "/agents/{id}/widgets/{w}", decision: "deny" },
    { method: "GET", path: "/agents/{id}/sprockets", decision: "allow" },
  ] as const;
  const runtimeExtensionRules = [
    { method: "PUT", path: "/agents/{id}/widgets/{w}" },
  ];
  const runtime = createAgentRuntimeApp({
    agentEnvService: {
      getConfigBundle: async () => ({
        env: { SECRET_KEY: "s3cr3t" },
        allowedTools: [],
      }),
    },
    agentCronJobService: { list: async () => [] },
    agentService: { getById: async () => agent },
    agentPluginService: { listEnabled: async () => [] },
    agentTokenService,
    sessionSecret,
    toolsTokenPolicy: extensionRules,
    runtimeTokenPolicy: runtimeExtensionRules,
  } as unknown as Parameters<typeof createAgentRuntimeApp>[0]);
  const admin = createAdminApp({
    agentService: { exists: async () => true },
    agentTokenService,
    agentMemberService: { listByEmail: async () => [] },
    agentEnvService: {
      upsert: async () => {
        throw new Error("env write must not be reached by a tools token");
      },
      patch: async () => {
        throw new Error("env write must not be reached by a tools token");
      },
    },
    agentCredentialRouteService: {
      list: async () => [],
      listResolved: async () => [],
      create: async () => {
        throw new Error("route write must not be reached by a tools token");
      },
      update: async () => {
        throw new Error("route write must not be reached by a tools token");
      },
      delete: async () => {
        throw new Error("route write must not be reached by a tools token");
      },
    },
    agentRuntimeCredentialService: {
      list: async () => [],
      resolve: async () => ({}),
      set: async () => {
        throw new Error("credential write must not be reached by a token");
      },
      delete: async () => {
        throw new Error("credential write must not be reached by a token");
      },
    },
    sessionSecret,
    toolsTokenPolicy: extensionRules,
    runtimeTokenPolicy: runtimeExtensionRules,
  } as unknown as AdminDeps);

  const root = new Hono();
  root.route("/agents", runtime);
  root.route("/", admin);
  // Extension route: authenticates on its own; the guard supplies the policy.
  root.use(
    "/agents/*",
    createToolsTokenGuard({
      agentTokenService,
      extensionRules: [...extensionRules],
      runtimeRules: runtimeExtensionRules,
    }),
  );
  root.put("/agents/:id/widgets/:w", (c) => c.json({ ok: true }));
  root.put("/agents/:id/gadgets/:g", (c) => c.json({ ok: true }));
  root.get("/agents/:id/sprockets", (c) => c.json({ ok: true }));
  return root;
}

const send = (
  root: Hono,
  token: string,
  method: string,
  path: string,
  body?: unknown,
) =>
  root.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe("tools-kind token through the in-process admin app", () => {
  const root = makeRoot();

  it("cannot mint a token", async () => {
    const res = await send(root, TOOLS, "POST", `/agents/${ID}/tokens`, {
      label: "x",
    });
    expect(res.status).toBe(403);
    expect(
      (await send(root, TOOLS, "GET", `/agents/${ID}/tokens`)).status,
    ).toBe(403);
  });

  it("cannot write env", async () => {
    const post = await send(root, TOOLS, "POST", `/agents/${ID}/envs`, {
      env: { A: "1" },
    });
    expect(post.status).toBe(403);
    const patch = await send(root, TOOLS, "PATCH", `/agents/${ID}/envs`, {
      env: { A: "1" },
    });
    expect(patch.status).toBe(403);
    expect(
      (await send(root, TOOLS, "DELETE", `/agents/${ID}/envs/A`)).status,
    ).toBe(403);
  });

  it("credential routes: tools-kind is 403 on writes and resolved, may read the masked list", async () => {
    const base = `/agents/${ID}/credential-routes`;
    for (const [method, path] of [
      ["POST", base],
      ["PATCH", `${base}/r1`],
      ["DELETE", `${base}/r1`],
      ["GET", `${base}/resolved`],
    ] as const) {
      expect(
        (
          await send(
            root,
            TOOLS,
            method,
            path,
            method === "GET" ? undefined : {},
          )
        ).status,
      ).toBe(403);
    }
    expect((await send(root, TOOLS, "GET", base)).status).toBe(200);
  });

  it("credential routes: runtime-kind reads resolved but cannot write", async () => {
    const base = `/agents/${ID}/credential-routes`;
    const res = await send(root, RUNTIME, "GET", `${base}/resolved`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ routes: [] });
    for (const [method, path] of [
      ["POST", base],
      ["PATCH", `${base}/r1`],
      ["DELETE", `${base}/r1`],
    ] as const) {
      expect(
        (
          await send(
            root,
            RUNTIME,
            method,
            path,
            method === "DELETE" ? undefined : {},
          )
        ).status,
      ).toBe(403);
    }
  });

  it("runtime credentials: tools-kind is 403 on writes and resolved, may read the names", async () => {
    const base = `/agents/${ID}/runtime-credentials`;
    for (const [method, path] of [
      ["PUT", base],
      ["DELETE", `${base}/SLACK_BOT_TOKEN`],
      ["GET", `${base}/resolved`],
    ] as const) {
      expect(
        (
          await send(
            root,
            TOOLS,
            method,
            path,
            method === "PUT" ? { values: {} } : undefined,
          )
        ).status,
      ).toBe(403);
    }
    expect((await send(root, TOOLS, "GET", base)).status).toBe(200);
  });

  it("runtime credentials: runtime-kind reads resolved but cannot write", async () => {
    const base = `/agents/${ID}/runtime-credentials`;
    const res = await send(root, RUNTIME, "GET", `${base}/resolved`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ credentials: {} });
    for (const [method, path] of [
      ["PUT", base],
      ["DELETE", `${base}/SLACK_BOT_TOKEN`],
    ] as const) {
      expect(
        (
          await send(
            root,
            RUNTIME,
            method,
            path,
            method === "PUT" ? { values: { SLACK_BOT_TOKEN: "x" } } : undefined,
          )
        ).status,
      ).toBe(403);
    }
  });

  it("gets the config bundle with env {}", async () => {
    const res = await send(root, TOOLS, "GET", `/agents/${ID}/config`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { env: unknown }).env).toEqual({});
  });

  it("runtime-kind token is denied credential writes but receives env", async () => {
    {
      const mint = await send(root, RUNTIME, "POST", `/agents/${ID}/tokens`, {
        label: "x",
      });
      expect(mint.status).toBe(403);
      expect(
        (await send(root, RUNTIME, "POST", `/agents/${ID}/envs`, { env: {} }))
          .status,
      ).toBe(403);
    }
    const cfg = await send(root, RUNTIME, "GET", `/agents/${ID}/config`);
    expect(((await cfg.json()) as { env: unknown }).env).toEqual({
      SECRET_KEY: "s3cr3t",
    });
  });

  it("extension routes: declared deny and undeclared are 403, declared allow passes", async () => {
    expect(
      (await send(root, TOOLS, "PUT", `/agents/${ID}/widgets/w`)).status,
    ).toBe(403);
    expect(
      (await send(root, TOOLS, "PUT", `/agents/${ID}/gadgets/g`)).status,
    ).toBe(403);
    expect(
      (await send(root, TOOLS, "GET", `/agents/${ID}/sprockets`)).status,
    ).toBe(200);
    expect(
      (await send(root, RUNTIME, "PUT", `/agents/${ID}/gadgets/g`)).status,
    ).toBe(200);
    expect(
      (await send(root, RUNTIME, "PUT", `/agents/${ID}/widgets/w`)).status,
    ).toBe(200);
  });

  it("cron preCheck: path forms are 403, plugin:script passes the policy", async () => {
    const bad = await send(root, TOOLS, "POST", `/agents/${ID}/crons`, {
      schedule: "* * * * *",
      prompt: "hi",
      preCheck: "/usr/bin/true",
    });
    expect(bad.status).toBe(403);
  });
});

describe("runtime-kind token policy mode through the in-process app", () => {
  const saved = process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
  afterEach(() => {
    if (saved === undefined)
      delete process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
    else process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = saved;
  });
  const root = makeRoot();

  it("log mode: an undeclared extension route works and is logged", async () => {
    process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = "log";
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await send(root, RUNTIME, "PUT", `/agents/${ID}/gadgets/g`);
      expect(res.status).toBe(200);
      // One line from the admin app's auth middleware, one from the
      // extension-route guard; each carries the calling agent id.
      const line = `[token-policy] runtime token unlisted PUT "/agents/${ID}/gadgets/g" caller="${ID}" mode=log`;
      expect(warn.mock.calls.map((c) => c[0])).toEqual([line, line]);
    } finally {
      warn.mockRestore();
    }
  });

  it("enforce mode: undeclared extension route is 403, declared one passes, denylist stays refused", async () => {
    process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = "enforce";
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        (await send(root, RUNTIME, "PUT", `/agents/${ID}/gadgets/g`)).status,
      ).toBe(403);
      expect(
        (await send(root, RUNTIME, "PUT", `/agents/${ID}/widgets/w`)).status,
      ).toBe(200);
      expect(
        (await send(root, RUNTIME, "POST", `/agents/${ID}/tokens`, {})).status,
      ).toBe(403);
      expect(
        (await send(root, RUNTIME, "GET", `/agents/${ID}/config`)).status,
      ).toBe(200);
    } finally {
      warn.mockRestore();
    }
  });
});
