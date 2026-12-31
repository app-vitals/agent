/**
 * admin/src/admin-ui-agent-template.smoke.test.ts
 * Smoke tests for the ATP-2.4 agent template UI via app.request(): inherited /
 * custom badges on the agent page, detach / reattach, reset to template, and
 * the provisioning form's template defaults and opt-out. In-memory doubles.
 */

import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import {
  AGENT_ID,
  MOCK_CRON,
  MOCK_TOOL,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import type { TemplateView } from "./agent-templates.ts";
import type { CallerScope } from "./caller-scope.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

const TYPE = resolveDefaultSpecialtyName();
const d = new Date("2024-01-01");

let cookie: string;
beforeAll(async () => {
  cookie = await makeSessionCookie();
});

interface ApiCall {
  path: string;
  method: string;
  body: unknown;
}

/** In-memory stand-in for the agents API app's `request`. */
function fakeAgentsApi(opts: { status?: number } = {}) {
  const calls: ApiCall[] = [];
  const api = async (path: string, init?: RequestInit) => {
    calls.push({
      path,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const status = opts.status ?? 200;
    return status === 200
      ? Response.json({ ok: true })
      : Response.json({ error: "agent is detached" }, { status });
  };
  return { api, calls };
}

function detailDeps(
  over: {
    detached?: boolean;
    agentsApi?: ReturnType<typeof fakeAgentsApi>["api"];
    resolveMerged?: () => Promise<unknown>;
  } = {},
) {
  const base = makeMockDeps();
  return makeMockDeps({
    ...(over.agentsApi ? { agentsApi: over.agentsApi } : {}),
    ...(over.resolveMerged
      ? {
          templateReconcile: {
            reconcile: async () => {},
            resolveMerged: over.resolveMerged,
          } as never,
        }
      : {}),
    agentService: {
      ...base.agentService,
      getDetail: async () => ({
        ...(await base.agentService.getDetail(AGENT_ID)),
        id: AGENT_ID,
        name: "Test Agent",
        slackId: null,
        selfHosted: false,
        specialty: TYPE,
        createdAt: d,
        updatedAt: d,
        repos: [],
        reviewAuthorAllowlist: [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: false,
        missingRequiredEnv: [],
        templateDetached: over.detached ?? false,
      }),
    },
    agentEnvService: {
      ...base.agentEnvService,
      getByAgentId: async () => ({
        env: { TPL_KEY: "a", MINE: "b" },
        secretKeys: [],
        sources: { TPL_KEY: "template", MINE: "custom" },
      }),
    },
    agentToolService: {
      ...base.agentToolService,
      list: async () => [
        { ...MOCK_TOOL, id: "t-tpl", pattern: "Read", source: "template" },
        { ...MOCK_TOOL, id: "t-own", pattern: "Bash(ls:*)", source: "custom" },
      ],
    },
    agentPluginService: {
      ...base.agentPluginService,
      list: async () => [
        {
          id: "p-tpl",
          agentId: AGENT_ID,
          source: "template",
          name: "tpl-plugin",
          version: null,
          enabled: true,
          createdAt: d,
          updatedAt: d,
        },
      ],
    },
    agentCronJobService: {
      ...base.agentCronJobService,
      listWithRunSummary: async () => [
        {
          ...MOCK_CRON,
          id: "c-tpl",
          name: "tpl-cron",
          source: "template",
          lastRun: null,
          runCountToday: 0,
        },
      ],
    },
  });
}

const get = (app: ReturnType<typeof createAdminUIApp>, path: string) =>
  app.request(path, { headers: { Cookie: `admin_session=${cookie}` } });

const post = (
  app: ReturnType<typeof createAdminUIApp>,
  path: string,
  fields: Record<string, string> = {},
) =>
  app.request(path, {
    method: "POST",
    body: new URLSearchParams(fields).toString(),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `admin_session=${cookie}`,
    },
  });

/** Concatenated HTML of every agent section page (the template UI is spread across them). */
async function allSectionsHtml(
  app: ReturnType<typeof createAdminUIApp>,
): Promise<string> {
  const pages = await Promise.all(
    [
      "",
      "/automation",
      "/connections",
      "/environment",
      "/tools",
      "/policy",
    ].map(async (s) =>
      (await get(app, `/admin/agents/${AGENT_ID}${s}`)).text(),
    ),
  );
  return pages.join("\n");
}

describe("agent page template badges (ATP-2.4)", () => {
  it("marks every env, tool, plugin and cron as inherited or custom", async () => {
    const { api } = fakeAgentsApi();
    const html = await allSectionsHtml(
      createAdminUIApp(detailDeps({ agentsApi: api })),
    );
    // 1 env + 1 tool + 1 plugin + 1 cron inherited; 1 env + 1 tool custom.
    expect(html.match(/data-source="template"/g)).toHaveLength(4);
    expect(html.match(/data-source="custom"/g)).toHaveLength(2);
    expect(html).toContain("badge-template");
    expect(html).toContain("badge-custom");
  });

  it("labels rows Default, Template or Agent by winning layer", async () => {
    const { api } = fakeAgentsApi();
    const layer = (l: string) => new Map([["x", { layer: l }]]);
    const merged = {
      env: new Map([["TPL_KEY", { layer: "account" }]]),
      tool: new Map([["Read", { layer: "specialty-default" }]]),
      plugin: new Map([["tpl-plugin", { layer: "specialty-default" }]]),
      cron: new Map([["tpl-cron", { layer: "account-specialty" }]]),
      marketplace: layer("x"),
    };
    const html = await allSectionsHtml(
      createAdminUIApp(
        detailDeps({ agentsApi: api, resolveMerged: async () => merged }),
      ),
    );
    // Specialist defaults: tool + plugin. Account items: env + cron. Custom: env + tool.
    expect(html.match(/data-source="built-in">Default</g)).toHaveLength(2);
    expect(html.match(/data-source="template">Template</g)).toHaveLength(2);
    expect(html.match(/data-source="custom">Agent</g)).toHaveLength(2);
    expect(html).not.toContain(">template</span>");
    expect(html).not.toContain(">custom</span>");
  });

  it("labels a template cron whose winning layer is a specialist default Default", async () => {
    const { api } = fakeAgentsApi();
    const empty = new Map<string, { layer: string }>();
    const merged = {
      env: empty,
      tool: empty,
      plugin: empty,
      cron: new Map([["tpl-cron", { layer: "specialty-default" }]]),
      marketplace: empty,
    };
    const html = await (
      await get(
        createAdminUIApp(
          detailDeps({ agentsApi: api, resolveMerged: async () => merged }),
        ),
        `/admin/agents/${AGENT_ID}/automation`,
      )
    ).text();
    const row = html
      .slice(html.lastIndexOf("<tr", html.indexOf(">tpl-cron")))
      .split("</tr>")[0];
    expect(row).toContain('data-source="built-in">Default<');
  });

  it("falls back to the stored source when the merged template cannot be resolved", async () => {
    const { api } = fakeAgentsApi();
    const html = await allSectionsHtml(
      createAdminUIApp(
        detailDeps({
          agentsApi: api,
          resolveMerged: async () => {
            throw new Error("boom");
          },
        }),
      ),
    );
    expect(html.match(/data-source="template">Template</g)).toHaveLength(4);
    expect(html.match(/data-source="custom">Agent</g)).toHaveLength(2);
  });

  it("shows no template UI when the agents API seam is not wired", async () => {
    const html = await (
      await get(createAdminUIApp(detailDeps()), `/admin/agents/${AGENT_ID}`)
    ).text();
    expect(html).not.toContain("data-source=");
    expect(html).not.toContain("/template/detach");
  });

  it("an inherited env row flips to custom after it is edited", async () => {
    const sources: Record<string, string> = { TPL_KEY: "template" };
    const base = makeMockDeps();
    const { api } = fakeAgentsApi();
    const app = createAdminUIApp(
      makeMockDeps({
        agentsApi: api,
        agentEnvService: {
          ...base.agentEnvService,
          getByAgentId: async () => ({
            env: { TPL_KEY: "v" },
            secretKeys: [],
            sources: { ...sources },
          }),
          // Mirrors AgentEnvService.patch: an explicit write is custom.
          patch: async (_id: string, env: Record<string, string>) => {
            for (const k of Object.keys(env)) sources[k] = "custom";
          },
        },
      }),
    );
    const before = await allSectionsHtml(app);
    expect(before).toContain('data-source="template"');
    await post(app, `/admin/agents/${AGENT_ID}/envs`, {
      key: "TPL_KEY",
      value: "mine",
    });
    const after = await allSectionsHtml(app);
    expect(after).not.toContain('data-source="template"');
    expect(after).toContain('data-source="custom"');
  });
});

describe("detach / reattach (ATP-2.4)", () => {
  it("attached agent offers Detach; POST calls the detach endpoint", async () => {
    const { api, calls } = fakeAgentsApi();
    const app = createAdminUIApp(detailDeps({ agentsApi: api }));
    const html = await allSectionsHtml(app);
    expect(html).toContain(`/admin/agents/${AGENT_ID}/template/detach`);
    expect(html).not.toContain(`/template/reattach`);

    const res = await post(app, `/admin/agents/${AGENT_ID}/template/detach`);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`/admin/agents/${AGENT_ID}`);
    // Rendering the Overview only reads; the writes are what matter here.
    expect(calls.filter((c) => c.method !== "GET")).toEqual([
      {
        path: `/agents/${AGENT_ID}/template/detach`,
        method: "POST",
        body: undefined,
      },
    ]);
  });

  it("detached agent shows a Detached state with Reattach; POST calls the reattach endpoint", async () => {
    const { api, calls } = fakeAgentsApi();
    const app = createAdminUIApp(
      detailDeps({ agentsApi: api, detached: true }),
    );
    const html = await allSectionsHtml(app);
    expect(html).toContain("Detached from template");
    expect(html).toContain(`/admin/agents/${AGENT_ID}/template/reattach`);
    expect(html).not.toContain(`/template/detach`);
    // No per-item reset while detached (the API answers 409).
    expect(html).not.toContain(`/template/reset`);

    const res = await post(app, `/admin/agents/${AGENT_ID}/template/reattach`);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`/admin/agents/${AGENT_ID}`);
    expect(calls.filter((c) => c.method !== "GET").map((c) => c.path)).toEqual([
      `/agents/${AGENT_ID}/template/reattach`,
    ]);
  });

  it("surfaces an API failure as an error on the agent page", async () => {
    const { api } = fakeAgentsApi({ status: 409 });
    const app = createAdminUIApp(detailDeps({ agentsApi: api }));
    const res = await post(app, `/admin/agents/${AGENT_ID}/template/detach`);
    expect(res.status).toBe(302);
    expect(decodeURIComponent(res.headers.get("Location") ?? "")).toContain(
      "agent is detached",
    );
  });

  it("is 404-safe without the agents API seam", async () => {
    const res = await post(
      createAdminUIApp(detailDeps()),
      `/admin/agents/${AGENT_ID}/template/detach`,
    );
    expect(res.status).toBe(404);
  });
});

describe("reset to template (ATP-2.4)", () => {
  it("custom rows get a per-item reset; template rows do not", async () => {
    const { api } = fakeAgentsApi();
    const html = await allSectionsHtml(
      createAdminUIApp(detailDeps({ agentsApi: api })),
    );
    // custom env MINE and custom tool Bash(ls:*) -> 2 per-item resets, plus
    // the agent-wide reset.
    expect(html.match(/name="kind" value="(env|tool)"/g)).toHaveLength(2);
    expect(html).toContain(`/admin/agents/${AGENT_ID}/template/reset`);
  });

  it("POST with kind and key resets one item", async () => {
    const { api, calls } = fakeAgentsApi();
    const app = createAdminUIApp(detailDeps({ agentsApi: api }));
    const res = await post(app, `/admin/agents/${AGENT_ID}/template/reset`, {
      kind: "env",
      key: "MINE",
    });
    expect(res.status).toBe(302);
    expect(calls).toEqual([
      {
        path: `/agents/${AGENT_ID}/template/reset`,
        method: "POST",
        body: { kind: "env", key: "MINE" },
      },
    ]);
  });

  it("POST without kind/key resets everything", async () => {
    const { api, calls } = fakeAgentsApi();
    const app = createAdminUIApp(detailDeps({ agentsApi: api }));
    const res = await post(app, `/admin/agents/${AGENT_ID}/template/reset`);
    expect(res.headers.get("Location")).toBe(`/admin/agents/${AGENT_ID}`);
    expect(calls[0]?.body).toEqual({});
  });

  it("a per-item reset redirects to the section that owns the row", async () => {
    const { api } = fakeAgentsApi();
    const app = createAdminUIApp(detailDeps({ agentsApi: api }));
    const cases: Array<[string, string]> = [
      ["env", "/environment"],
      ["tool", "/tools"],
      ["plugin", "/tools"],
      ["cron", "/automation"],
    ];
    for (const [kind, suffix] of cases) {
      const res = await post(app, `/admin/agents/${AGENT_ID}/template/reset`, {
        kind,
        key: "k",
      });
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(
        `/admin/agents/${AGENT_ID}${suffix}`,
      );
    }
  });

  it("rejects an unknown kind without calling the API", async () => {
    const { api, calls } = fakeAgentsApi();
    const app = createAdminUIApp(detailDeps({ agentsApi: api }));
    const res = await post(app, `/admin/agents/${AGENT_ID}/template/reset`, {
      kind: "bogus",
      key: "x",
    });
    expect(res.status).toBe(302);
    expect(decodeURIComponent(res.headers.get("Location") ?? "")).toContain(
      "Unknown",
    );
    expect(calls).toHaveLength(0);
  });
});

describe("provisioning form (ATP-2.4)", () => {
  const template: TemplateView = {
    id: "t1",
    accountId: null,
    specialty: null,
    createdAt: d,
    updatedAt: d,
    items: [
      {
        kind: "env",
        key: "LOG_LEVEL",
        payload: { value: "debug" },
        updatedAt: d,
      },
      { kind: "tool", key: "Read", payload: {}, updatedAt: d },
    ],
  };
  const templateService = {
    list: async () => [template],
    replace: async () => {
      throw new Error("unused");
    },
    putItem: async () => {
      throw new Error("unused");
    },
    deleteItem: async () => {
      throw new Error("unused");
    },
    delete: async () => {},
  };

  function createDeps() {
    const created: Array<Record<string, unknown>> = [];
    const patched: Array<Record<string, string>> = [];
    const plain = makeMockDeps();
    const deps = makeMockDeps({
      templateService,
      agentService: {
        ...plain.agentService,
        create: async (
          ...args: Parameters<typeof plain.agentService.create>
        ) => {
          created.push(args[0] as unknown as Record<string, unknown>);
          return plain.agentService.create(...args);
        },
      },
      agentEnvService: {
        ...plain.agentEnvService,
        patch: async (_id: string, env: Record<string, string>) => {
          patched.push(env);
        },
      },
    });
    return { deps, created, patched };
  }

  it("shows template-provided values as defaults and an opt-out checkbox", async () => {
    const html = await (
      await get(createAdminUIApp(createDeps().deps), "/admin/agents/new")
    ).text();
    expect(html).toContain('name="templateDetached"');
    expect(html).toContain("LOG_LEVEL");
    expect(html).toContain("debug");
    expect(html).toContain("Read");
    expect(html).toContain('name="env"');
  });

  it("omits the template section when no template service is wired", async () => {
    const html = await (
      await get(createAdminUIApp(makeMockDeps()), "/admin/agents/new")
    ).text();
    expect(html).not.toContain('name="templateDetached"');
  });

  it("opt-out checkbox sends templateDetached:true", async () => {
    const { deps, created } = createDeps();
    const res = await post(createAdminUIApp(deps), "/admin/agents", {
      name: "Test Agent",
      type: TYPE,
      templateDetached: "true",
    });
    expect(res.status).toBe(302);
    expect(created[0]?.templateDetached).toBe(true);
  });

  it("without the checkbox the agent follows the template", async () => {
    const { deps, created } = createDeps();
    await post(createAdminUIApp(deps), "/admin/agents", {
      name: "Test Agent",
      type: TYPE,
    });
    expect(created[0]?.templateDetached).not.toBe(true);
  });

  it("form-entered env values are passed as explicit overrides", async () => {
    const { deps, patched } = createDeps();
    await post(createAdminUIApp(deps), "/admin/agents", {
      name: "Test Agent",
      type: TYPE,
      env: "LOG_LEVEL=info\n# comment\n\nEXTRA = two words",
    });
    expect(patched.some((e) => e.LOG_LEVEL === "info")).toBe(true);
    expect(patched.some((e) => e.EXTRA === "two words")).toBe(true);
  });
});

describe("agent Marketplaces card (TMK-3.1)", () => {
  const row = (over: Record<string, unknown>) => ({
    id: "m-x",
    agentId: AGENT_ID,
    name: "x",
    source: "acme/x",
    ref: null,
    rowSource: "custom",
    enabled: true,
    createdAt: d,
    updatedAt: d,
    ...over,
  });

  function marketplaceApp() {
    const deps = detailDeps({ agentsApi: fakeAgentsApi().api });
    const agentDetail = deps.agentService.getDetail;
    return createAdminUIApp({
      ...deps,
      agentService: {
        ...deps.agentService,
        getDetail: async (id: string) => ({
          ...(await agentDetail(id)),
          bakedMarketplaces: ["baked-mp"],
        }),
      },
      agentMarketplaceService: {
        list: async () => [
          row({ id: "m-tpl", name: "tpl-mp", rowSource: "template" }),
          row({ id: "m-own", name: "own-mp", rowSource: "custom" }),
          row({
            id: "m-dead",
            name: "dead-mp",
            rowSource: "template",
            enabled: false,
          }),
        ],
        upsert: async () => row({}),
        remove: async () => undefined,
      },
    } as never);
  }

  async function card(): Promise<string> {
    const html = await (
      await get(marketplaceApp(), `/admin/agents/${AGENT_ID}/tools`)
    ).text();
    const start = html.indexOf('id="marketplaces-table"');
    return html.slice(start, html.indexOf("</table>", start));
  }

  const rowHtml = (html: string, name: string) =>
    html
      .slice(html.lastIndexOf("<tr", html.indexOf(`>${name}`)))
      .split("</tr>")[0] ?? "";

  it("badges template and custom rows", async () => {
    const html = await card();
    expect(rowHtml(html, "tpl-mp")).toContain('data-source="template"');
    expect(rowHtml(html, "own-mp")).toContain('data-source="custom"');
  });

  it("marks tombstoned rows disabled", async () => {
    const html = await card();
    const dead = rowHtml(html, "dead-mp");
    expect(dead).toContain('data-disabled="true"');
    expect(dead).toContain(">disabled</span>");
    expect(dead).not.toContain("marketplaces/delete");
    const live = rowHtml(html, "tpl-mp");
    expect(live).not.toContain("data-disabled");
    expect(live).toContain("marketplaces/delete");
  });

  it("renders baked rows as Default, from image", async () => {
    const html = await card();
    expect(html).toContain('data-baked-marketplace="baked-mp"');
    expect(html).toContain("from image");
    expect(rowHtml(html, "baked-mp")).toContain(
      'data-source="built-in">Default<',
    );
  });

  it("suggests template-sourced marketplace names for the plugin field, not tombstones", async () => {
    const html = await (
      await get(marketplaceApp(), `/admin/agents/${AGENT_ID}/tools`)
    ).text();
    const list = html.slice(html.indexOf('id="plugin-marketplaces"'));
    const datalist = list.slice(0, list.indexOf("</datalist>"));
    expect(datalist).toContain('value="tpl-mp"');
    expect(datalist).toContain('value="own-mp"');
    expect(datalist).toContain('value="baked-mp"');
    expect(datalist).not.toContain("dead-mp");
  });
});

describe("sync with template (preview and apply)", () => {
  const PREVIEW = `/admin/agents/${AGENT_ID}/template/sync`;
  const zero = () => ({ created: 0, updated: 0, adopted: 0, deleted: 0 });
  const PREVIEW_RESULT = {
    agentId: AGENT_ID,
    status: "reconciled" as const,
    counts: {
      env: { created: 2, updated: 0, adopted: 0, deleted: 0 },
      tool: { ...zero(), updated: 3 },
      plugin: { ...zero(), adopted: 4 },
      cron: { ...zero(), deleted: 5 },
      marketplace: zero(),
    },
    systemCrons: { created: 0, updated: 0, deleted: 0 },
    conflicts: [{ kind: "cron", key: "nightly", reason: "cron_name_conflict" }],
    toolsEmptyGuarded: false,
    settings: [
      {
        key: "restrictSlackToMembers",
        action: "apply",
        agentValue: false,
        templateValue: true,
      },
    ],
    leftAlone: { env: 6, tool: 0, plugin: 0, cron: 0, marketplace: 0 },
  };

  function setup(
    over: {
      detached?: boolean;
      drift?: boolean;
      scope?: CallerScope;
      noEngine?: boolean;
      throws?: boolean;
      warning?: string;
      missingSecret?: string;
    } = {},
  ) {
    const syncs: string[] = [];
    const previews: string[] = [];
    const fake = fakeAgentsApi();
    const base = detailDeps({ agentsApi: fake.api, detached: over.detached });
    const drift = over.drift === false ? [] : PREVIEW_RESULT.settings.slice();
    const deps = makeMockDeps({
      ...base,
      agentsApi: fake.api,
      ...(over.scope
        ? { callerScopeResolver: async () => over.scope as CallerScope }
        : {}),
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) => {
          const detail = await base.agentService.getDetail(id);
          // The agent still holds the value last applied from the template,
          // so the template's differing value is an "apply".
          return (
            detail && {
              ...detail,
              accountId: "acct-1",
              templateApplied: { restrictSlackToMembers: false },
            }
          );
        },
      },
      templateReconcile: over.noEngine
        ? undefined
        : ({
            resolveSettings: async () =>
              over.drift === false ? {} : { restrictSlackToMembers: true },
            preview: async (id: string) => {
              previews.push(id);
              if (over.throws) throw new Error("preview boom");
              return { ...PREVIEW_RESULT, settings: drift };
            },
            sync: async (id: string) => {
              syncs.push(id);
              if (over.throws) throw new Error("sync boom");
              return {
                ...PREVIEW_RESULT,
                settings: drift,
                ...(over.warning ? { warning: over.warning } : {}),
                ...(over.missingSecret
                  ? {
                      incomplete: true,
                      secrets: [
                        { name: over.missingSecret, status: "missing" },
                        { name: "PRESENT_TOKEN", status: "shared" },
                      ],
                    }
                  : {}),
              };
            },
          } as never),
    } as never);
    return { app: createAdminUIApp(deps), syncs, previews, calls: fake.calls };
  }

  const asEmail = async (email: string) => ({
    Cookie: `admin_session=${await makeSessionCookie(undefined, "sub", email, false)}`,
  });
  const scoped = (role: "owner" | "member", agentIds = [AGENT_ID]) =>
    ({ kind: "scoped", accountId: "acct-1", agentIds, role }) as CallerScope;

  it("the preview lists the changes per kind and writes nothing", async () => {
    const { app, syncs, previews } = setup();
    const res = await get(app, PREVIEW);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-kind="env"');
    expect(html).toContain('data-kind="plugin"');
    expect(html).toContain("Restrict Slack to members");
    expect(html).toContain("cron_name_conflict");
    expect(html).toContain('data-left-alone="6"');
    expect(html).toContain("applied after");
    expect(html).toContain(`action="${PREVIEW}"`);
    expect(previews).toEqual([AGENT_ID]);
    expect(syncs).toEqual([]);
  });

  it("the confirm applies the sync and returns to Overview with a banner", async () => {
    const { app, syncs } = setup();
    const res = await post(app, PREVIEW);
    expect(res.status).toBe(302);
    const loc = res.headers.get("Location") ?? "";
    expect(loc).toContain(`/admin/agents/${AGENT_ID}`);
    expect(loc).toContain("success=template_synced");
    expect(syncs).toEqual([AGENT_ID]);
    const page = await (await get(app, loc)).text();
    expect(page).toContain("Synced with template.");
  });

  it("a sync whose workload update failed shows the warning next to the banner", async () => {
    const warning =
      "image updated, but reconciling the agent workload failed: cluster unreachable";
    const { app, syncs } = setup({ warning });
    const res = await post(app, PREVIEW);
    expect(res.status).toBe(302);
    const loc = res.headers.get("Location") ?? "";
    expect(loc).toContain("success=template_synced");
    expect(new URL(loc, "http://x").searchParams.get("warning")).toBe(warning);
    expect(syncs).toEqual([AGENT_ID]);
    const page = await (await get(app, loc)).text();
    expect(page).toContain("Synced with template.");
    expect(page).toContain("cluster unreachable");
  });

  it("a sync that leaves a secret missing names it next to the banner", async () => {
    const { app } = setup({ warning: "first", missingSecret: "WIDGET_TOKEN" });
    const loc = (await post(app, PREVIEW)).headers.get("Location") ?? "";
    expect(loc).toContain("success=template_synced");
    const warning = new URL(loc, "http://x").searchParams.get("warning");
    expect(warning).toStartWith("first; Missing secrets: WIDGET_TOKEN.");
    expect(warning).not.toContain("PRESENT_TOKEN");
    expect(await (await get(app, loc)).text()).toContain("WIDGET_TOKEN");
  });

  it("a sync without a warning adds no warning to the redirect", async () => {
    const { app } = setup();
    const loc = (await post(app, PREVIEW)).headers.get("Location") ?? "";
    expect(loc).not.toContain("warning=");
  });

  it("a detached agent can be synced and stays detached", async () => {
    const { app, syncs, calls } = setup({ detached: true });
    expect((await get(app, PREVIEW)).status).toBe(200);
    expect((await post(app, PREVIEW)).status).toBe(302);
    expect(syncs).toEqual([AGENT_ID]);
    expect(calls).toEqual([]);
  });

  for (const [name, scope, email] of [
    ["owner", scoped("owner"), "owner@example.com"],
    ["member", scoped("member"), "member@example.com"],
  ] as const) {
    it(`${name} of the agent can preview and sync`, async () => {
      const { app, syncs } = setup({ scope });
      const headers = await asEmail(email);
      expect((await app.request(PREVIEW, { headers })).status).toBe(200);
      const res = await app.request(PREVIEW, { method: "POST", headers });
      expect(res.status).toBe(302);
      expect(syncs).toEqual([AGENT_ID]);
    });
  }

  it("a non-member gets 403 on both routes and nothing runs", async () => {
    const { app, syncs, previews } = setup({
      scope: scoped("member", ["other-agent"]),
    });
    const headers = await asEmail("stranger@example.com");
    expect((await app.request(PREVIEW, { headers })).status).toBe(403);
    expect(
      (await app.request(PREVIEW, { method: "POST", headers })).status,
    ).toBe(403);
    expect(syncs).toEqual([]);
    expect(previews).toEqual([]);
  });

  it("unauthenticated is not allowed and nothing runs", async () => {
    const { app, syncs } = setup();
    const res = await app.request(PREVIEW, { method: "POST" });
    expect([301, 302, 401, 403]).toContain(res.status);
    expect(res.status === 302 ? res.headers.get("Location") : "").not.toContain(
      "success=",
    );
    expect(syncs).toEqual([]);
  });

  it("a failed preview or sync logs the error with the agent id", async () => {
    const { app, syncs, previews } = setup({ throws: true });
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const pre = await get(app, PREVIEW);
      expect(pre.status).toBe(302);
      expect(pre.headers.get("Location") ?? "").toContain("error=");
      const res = await post(app, PREVIEW);
      expect(res.status).toBe(302);
      const loc = res.headers.get("Location") ?? "";
      expect(loc).toContain("error=");
      expect(loc).not.toContain("success=");
      expect(previews).toEqual([AGENT_ID]);
      expect(syncs).toEqual([AGENT_ID]);
      const logged = spy.mock.calls.map((c) => ({
        msg: c.slice(0, -1).join(" "),
        err: c.at(-1) as Error,
      }));
      const previewLog = logged.find((l) => l.msg.includes("preview failed"));
      const syncLog = logged.find((l) => l.msg.includes("sync failed"));
      expect(previewLog?.msg).toContain(AGENT_ID);
      expect(previewLog?.err.message).toBe("preview boom");
      expect(syncLog?.msg).toContain(AGENT_ID);
      expect(syncLog?.err.message).toBe("sync boom");
    } finally {
      spy.mockRestore();
    }
  });

  it("without a template engine both routes are 404", async () => {
    const { app } = setup({ noEngine: true });
    expect((await get(app, PREVIEW)).status).toBe(404);
    expect((await post(app, PREVIEW)).status).toBe(404);
  });

  it("the retired apply-settings route is gone", async () => {
    const { app, syncs } = setup();
    const res = await post(
      app,
      `/admin/agents/${AGENT_ID}/template/apply-settings`,
    );
    expect(res.status).toBe(404);
    expect(syncs).toEqual([]);
  });

  describe("card states", () => {
    const card = async (o: Parameters<typeof setup>[0]) => {
      const { app } = setup(o);
      return (
        await (await get(app, `/admin/agents/${AGENT_ID}`)).text()
      ).toString();
    };

    it("following: sync, reset and stop-following; no apply-settings", async () => {
      const html = await card({ drift: false });
      expect(html).toContain(`href="${PREVIEW}"`);
      expect(html).toContain("Sync with template");
      expect(html).toContain(`href="/admin/agents/${AGENT_ID}/template/reset"`);
      expect(html).toContain(`/admin/agents/${AGENT_ID}/template/detach`);
      expect(html).toContain("Stop following template");
      expect(html).not.toContain("apply-settings");
      expect(html).not.toContain("template-setting-drift");
    });

    it("drifted: the card notes the differing settings and links to Sync", async () => {
      const html = await card({ drift: true });
      expect(html).toContain("template-setting-drift");
      expect(html).toContain("Restrict Slack to members");
      expect(html).not.toContain("apply-settings");
    });

    it("detached: sync and follow-again, no reset or stop-following", async () => {
      const html = await card({ detached: true });
      expect(html).toContain(`href="${PREVIEW}"`);
      expect(html).toContain("Follow template again");
      expect(html).toContain(`/admin/agents/${AGENT_ID}/template/reattach`);
      expect(html).not.toContain("Stop following template");
      expect(html).not.toContain(`/template/reset"`);
    });
  });

  describe("reset to template", () => {
    it("asks for confirmation first, then resets", async () => {
      const { app, calls } = setup();
      const page = await (
        await get(app, `/admin/agents/${AGENT_ID}/template/reset`)
      ).text();
      expect(page).toContain(
        `action="/admin/agents/${AGENT_ID}/template/reset"`,
      );
      expect(calls).toEqual([]);
      const res = await post(app, `/admin/agents/${AGENT_ID}/template/reset`);
      expect(res.status).toBe(302);
      expect(calls.map((c) => c.path)).toEqual([
        `/agents/${AGENT_ID}/template/reset`,
      ]);
    });

    it("the confirm page is 403 for a non-member", async () => {
      const { app } = setup({ scope: scoped("member", ["other-agent"]) });
      const headers = await asEmail("stranger@example.com");
      const res = await app.request(
        `/admin/agents/${AGENT_ID}/template/reset`,
        {
          headers,
        },
      );
      expect(res.status).toBe(403);
    });
  });
});

describe("agent Policy card Default/Template/Agent labels (CFGUX-8.3)", () => {
  const FIELDS = [
    "autoPostReviews",
    "allowSelfReview",
    "cleanupMergedWorktrees",
    "minConfidence",
    "maxFindings",
    "cleanupAfterDays",
    "reviewRetentionDays",
    "reviewOnRequest",
  ];

  function policyDeps(
    templateApplied: Record<string, unknown> | null,
    wired = true,
  ) {
    const base = detailDeps();
    const { api } = fakeAgentsApi();
    return makeMockDeps({
      ...(wired ? { agentsApi: api } : {}),
      agentService: {
        ...base.agentService,
        getDetail: (async () => ({
          ...(await base.agentService.getDetail(AGENT_ID)),
          autoPostReviews: true,
          allowSelfReview: false,
          cleanupMergedWorktrees: true,
          minConfidence: 40,
          maxFindings: 5,
          cleanupAfterDays: 14,
          reviewRetentionDays: 30,
          reviewOnRequest: true,
          templateApplied,
        })) as never,
      },
    });
  }

  const labelOf = (html: string, key: string) =>
    new RegExp(
      `data-policy-source="([\\w-]+)" data-policy-field="${key}"`,
    ).exec(html)?.[1];

  it("shows Template when a field equals its recorded value, else Default or Agent", async () => {
    const html = await (
      await get(
        createAdminUIApp(
          policyDeps({
            autoPostReviews: true, // equal: Template
            minConfidence: 90, // agent has 40: Custom
            maxFindings: 5, // equal: Template
          }),
        ),
        `/admin/agents/${AGENT_ID}/policy`,
      )
    ).text();
    expect(labelOf(html, "autoPostReviews")).toBe("template");
    expect(labelOf(html, "maxFindings")).toBe("template");
    expect(labelOf(html, "minConfidence")).toBe("custom");
    // Never recorded by the template and at its default: Default.
    expect(labelOf(html, "allowSelfReview")).toBe("built-in");
    for (const f of FIELDS) expect(labelOf(html, f)).toBeDefined();
    expect(html).toContain(">Template</span>");
    expect(html).toContain(">Agent</span>");
    expect(html).toContain(">Default</span>");
  });

  it("with no applied record, a field at its default is Default and any other is Agent", async () => {
    const html = await (
      await get(
        createAdminUIApp(policyDeps(null)),
        `/admin/agents/${AGENT_ID}/policy`,
      )
    ).text();
    for (const f of FIELDS) {
      expect(labelOf(html, f)).toBe(
        f === "minConfidence" ? "custom" : "built-in",
      );
    }
  });

  it("shows no labels when templates are not available", async () => {
    const html = await (
      await get(
        createAdminUIApp(policyDeps({ minConfidence: 40 }, false)),
        `/admin/agents/${AGENT_ID}/policy`,
      )
    ).text();
    expect(html).not.toContain("data-policy-source");
  });
});

describe("agent repos card Default/Template/Agent labels (CFGUX-8.4)", () => {
  function repoDeps(templateApplied: Record<string, unknown> | null) {
    const base = detailDeps();
    const { api } = fakeAgentsApi();
    return makeMockDeps({
      agentsApi: api,
      agentService: {
        ...base.agentService,
        getDetail: (async () => ({
          ...(await base.agentService.getDetail(AGENT_ID)),
          repos: ["acme/app", "acme/mine"],
          templateApplied,
        })) as never,
      },
    });
  }

  const labelOf = (html: string, repo: string) =>
    new RegExp(`data-repo-source="(\\w+)" data-repo="${repo}"`).exec(html)?.[1];

  it("labels a repo in the applied list Template and any other Custom", async () => {
    const html = await (
      await get(
        createAdminUIApp(repoDeps({ repos: ["acme/app"] })),
        `/admin/agents/${AGENT_ID}/environment`,
      )
    ).text();
    expect(labelOf(html, "acme/app")).toBe("template");
    expect(labelOf(html, "acme/mine")).toBe("custom");
  });

  it("labels every repo Custom with no applied record", async () => {
    const html = await (
      await get(
        createAdminUIApp(repoDeps(null)),
        `/admin/agents/${AGENT_ID}/environment`,
      )
    ).text();
    expect(labelOf(html, "acme/app")).toBe("custom");
    expect(labelOf(html, "acme/mine")).toBe("custom");
  });
});

describe("agent image card Default/Template/Agent label (CFGUX-8.5)", () => {
  const images = [
    {
      id: "img-1",
      registryHost: "ghcr.io",
      repository: "acme/agent",
      tag: "1.0",
      digest: "sha256:a",
      platformBaseVersion: null,
    },
  ];

  function imageDeps(
    imageId: string | null,
    templateApplied: Record<string, unknown> | null,
  ) {
    const base = detailDeps();
    const api = async (path: string) =>
      path.endsWith("/images")
        ? Response.json({ images })
        : Response.json({ ok: true });
    return makeMockDeps({
      agentsApi: api,
      agentService: {
        ...base.agentService,
        getDetail: (async () => ({
          ...(await base.agentService.getDetail(AGENT_ID)),
          accountId: "acct-1",
          imageId,
          templateApplied,
        })) as never,
      },
    });
  }

  const labelOf = (html: string) =>
    /data-image-source="([\w-]+)"/.exec(
      html.slice(html.indexOf('id="agent-image-card"')),
    )?.[1];
  const page = async (deps: ReturnType<typeof imageDeps>) =>
    (
      await get(createAdminUIApp(deps), `/admin/agents/${AGENT_ID}/environment`)
    ).text();

  it("shows Template while the agent still holds the image the template applied", async () => {
    const html = await page(imageDeps("img-1", { imageId: "img-1" }));
    expect(labelOf(html)).toBe("template");
  });

  it("shows Agent for another image or one the template never applied, Default for none", async () => {
    expect(labelOf(await page(imageDeps("img-1", { imageId: "img-9" })))).toBe(
      "custom",
    );
    expect(labelOf(await page(imageDeps(null, { imageId: "img-1" })))).toBe(
      "custom",
    );
    expect(labelOf(await page(imageDeps("img-1", null)))).toBe("custom");
    expect(labelOf(await page(imageDeps(null, null)))).toBe("built-in");
  });
});

describe("agent services card Default/Template/Agent label (CFGUX-8.6)", () => {
  const pinned = { db: { image: "ghcr.io/acme/db@sha256:abc" } };

  function servicesDeps(
    services: Record<string, unknown> | null,
    templateApplied: Record<string, unknown> | null,
  ) {
    const base = detailDeps();
    return makeMockDeps({
      agentsApi: async () => Response.json({ ok: true }),
      agentService: {
        ...base.agentService,
        getDetail: (async () => ({
          ...(await base.agentService.getDetail(AGENT_ID)),
          accountId: "acct-1",
          services,
          templateApplied,
        })) as never,
      },
    });
  }

  const labelOf = (html: string) =>
    /data-services-source="([\w-]+)"/.exec(
      html.slice(html.indexOf('id="agent-services-card"')),
    )?.[1];
  const page = async (deps: ReturnType<typeof servicesDeps>) =>
    (
      await get(createAdminUIApp(deps), `/admin/agents/${AGENT_ID}/environment`)
    ).text();

  it("shows Template while the agent still holds the services the template applied", async () => {
    const html = await page(servicesDeps(pinned, { services: { ...pinned } }));
    expect(labelOf(html)).toBe("template");
  });

  it("shows Agent for changed, cleared or never applied services, Default for none", async () => {
    expect(
      labelOf(await page(servicesDeps(pinned, { services: { other: {} } }))),
    ).toBe("custom");
    expect(labelOf(await page(servicesDeps(null, { services: pinned })))).toBe(
      "custom",
    );
    expect(labelOf(await page(servicesDeps(pinned, null)))).toBe("custom");
    expect(labelOf(await page(servicesDeps(null, null)))).toBe("built-in");
  });
});

describe("agent allowlist cards Default/Template/Agent labels (CFGUX-10.1)", () => {
  function allowlistDeps(
    templateApplied: Record<string, unknown> | null,
    wired = true,
  ) {
    const base = detailDeps();
    const { api } = fakeAgentsApi();
    return makeMockDeps({
      ...(wired ? { agentsApi: api } : {}),
      agentService: {
        ...base.agentService,
        getDetail: (async () => ({
          ...(await base.agentService.getDetail(AGENT_ID)),
          reviewAuthorAllowlist: ["octocat", "hubot"],
          patchAuthorAllowlist: ["octocat"],
          templateApplied,
        })) as never,
      },
    });
  }

  const labelOf = (html: string, key: string) =>
    new RegExp(
      `data-policy-source="([\\w-]+)" data-policy-field="${key}"`,
    ).exec(html)?.[1];
  const page = async (deps: ReturnType<typeof allowlistDeps>) =>
    (
      await get(createAdminUIApp(deps), `/admin/agents/${AGENT_ID}/policy`)
    ).text();

  it("shows Template for a list equal to its recorded list and Custom otherwise", async () => {
    const html = await page(
      allowlistDeps({
        reviewAuthorAllowlist: ["octocat"], // agent differs: Custom
        patchAuthorAllowlist: ["octocat"], // equal: Template
      }),
    );
    expect(labelOf(html, "reviewAuthorAllowlist")).toBe("custom");
    expect(labelOf(html, "patchAuthorAllowlist")).toBe("template");
  });

  it("shows Template for the review list when it equals the record", async () => {
    const html = await page(
      allowlistDeps({ reviewAuthorAllowlist: ["octocat", "hubot"] }),
    );
    expect(labelOf(html, "reviewAuthorAllowlist")).toBe("template");
    // Never recorded: Custom.
    expect(labelOf(html, "patchAuthorAllowlist")).toBe("custom");
  });

  it("labels both Custom with no applied record, and shows none without templates", async () => {
    const html = await page(allowlistDeps(null));
    expect(labelOf(html, "reviewAuthorAllowlist")).toBe("custom");
    expect(labelOf(html, "patchAuthorAllowlist")).toBe("custom");
    const plain = await page(
      allowlistDeps({ patchAuthorAllowlist: ["octocat"] }, false),
    );
    expect(plain).not.toContain("data-policy-source");
  });
});

describe("agent members card Default/Template/Agent labels (CFGUX-10.2)", () => {
  function memberDeps(
    templateApplied: Record<string, unknown> | null,
    wired = true,
  ) {
    const base = detailDeps();
    const { api } = fakeAgentsApi();
    const now = new Date();
    return makeMockDeps({
      ...(wired ? { agentsApi: api } : {}),
      agentMemberService: {
        ...base.agentMemberService,
        listByAgentId: (async () => [
          { id: "m1", email: "a@example.com", createdAt: now },
          { id: "m2", email: "mine@example.com", createdAt: now },
        ]) as never,
      },
      agentService: {
        ...base.agentService,
        getDetail: (async () => ({
          ...(await base.agentService.getDetail(AGENT_ID)),
          templateApplied,
        })) as never,
      },
    });
  }

  const labelOf = (html: string, email: string) =>
    new RegExp(`data-member-source="(\\w+)" data-member="${email}"`).exec(
      html,
    )?.[1];
  const page = async (deps: ReturnType<typeof memberDeps>) =>
    (await get(createAdminUIApp(deps), `/admin/agents/${AGENT_ID}`)).text();

  it("labels a member in the applied list Template and any other Custom", async () => {
    const html = await page(memberDeps({ members: ["a@example.com"] }));
    expect(labelOf(html, "a@example.com")).toBe("template");
    expect(labelOf(html, "mine@example.com")).toBe("custom");
  });

  it("labels every member Custom with no record, and none without templates", async () => {
    const html = await page(memberDeps(null));
    expect(labelOf(html, "a@example.com")).toBe("custom");
    const plain = await page(memberDeps({ members: ["a@example.com"] }, false));
    expect(plain).not.toContain("data-member-source");
  });
});
