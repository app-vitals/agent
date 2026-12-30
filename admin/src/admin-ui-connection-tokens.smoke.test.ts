/**
 * admin/src/admin-ui-connection-tokens.smoke.test.ts
 * Smoke tests for the set, replace and remove forms of the stored chat,
 * source-control and voice tokens on the Connections tab, as a platform admin,
 * the account owner, an agent member and an outsider. In-process, no DB.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  AGENT_ID,
  makeFakeRuntimeCredentials,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import type { CallerScope } from "./caller-scope.ts";

const BASE = `/admin/agents/${AGENT_ID}`;
const SENTINEL = "sentinel-token-do-not-show";

interface TokenCase {
  name: string;
  value: string;
}

const TOKENS: TokenCase[] = [
  { name: "SLACK_BOT_TOKEN", value: `xoxb-${SENTINEL}` },
  { name: "SLACK_APP_TOKEN", value: `xapp-${SENTINEL}` },
  { name: "GH_TOKEN", value: `ghp_${SENTINEL}` },
  { name: "GROQ_API_KEY", value: `gsk_${SENTINEL}` },
  { name: "ELEVENLABS_API_KEY", value: `sk_${SENTINEL}` },
];

type Role = "admin" | "owner" | "member" | "outsider";
const ALLOWED: Role[] = ["admin", "owner", "member"];

const cookies = new Map<Role, string>();
beforeAll(async () => {
  cookies.set("admin", await makeSessionCookie());
  for (const role of ["owner", "member", "outsider"] as const) {
    cookies.set(
      role,
      await makeSessionCookie(undefined, role, `${role}@example.com`, false),
    );
  }
});

function setup(stored: string[] = []) {
  const record = makeFakeRuntimeCredentials(stored);
  const envPatches: Array<Record<string, string>> = [];
  const envDeletes: string[] = [];
  const base = makeMockDeps();
  const deps = makeMockDeps({
    agentRuntimeCredentialService: record,
    agentService: {
      ...base.agentService,
      getDetail: async () => ({
        ...(await base.agentService.getDetail(AGENT_ID)),
        accountId: "acct-1",
      }),
    } as typeof base.agentService,
    agentEnvService: {
      ...base.agentEnvService,
      patch: async (_id: string, env: Record<string, string>) => {
        envPatches.push(env);
      },
      deleteKey: async (_id: string, key: string) => {
        envDeletes.push(key);
      },
    },
    callerScopeResolver: async (email: string): Promise<CallerScope> => {
      const role = email.startsWith("owner") ? "owner" : "member";
      return email.startsWith("outsider")
        ? { kind: "scoped", accountId: "acct-other", agentIds: [], role }
        : { kind: "scoped", accountId: "acct-1", agentIds: [AGENT_ID], role };
    },
  });
  const events: Record<string, unknown>[] = [];
  const app = new Hono();
  app.use(
    "*",
    auditMiddleware({
      recorder: {
        record: async (e) => {
          events.push({ ...e });
        },
      },
      actions: AUDIT_ACTIONS,
    }),
  );
  app.route("/", createAdminUIApp(deps));

  const get = async (role: Role) =>
    (
      await app.request(`${BASE}/connections`, {
        headers: { Cookie: `admin_session=${cookies.get(role)}` },
      })
    ).text();
  const post = (
    role: Role,
    path: string,
    fields: Record<string, string> = {},
  ) =>
    app.request(`${BASE}${path}`, {
      method: "POST",
      headers: {
        Cookie: `admin_session=${cookies.get(role)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });

  return { record, envPatches, envDeletes, events, get, post };
}

/** The redirect target, decoded; asserts no value travels in it. */
function location(res: Response): string {
  const raw = decodeURIComponent(res.headers.get("location") ?? "");
  expect(raw).not.toContain(SENTINEL);
  return raw.replace(/\+/g, " ");
}

const setAction = (name: string) => `${BASE}/connection-tokens/${name}`;

describe("stored token forms on the Connections tab", () => {
  for (const { name, value } of TOKENS) {
    for (const role of ALLOWED) {
      it(`${role}: sets ${name} in the runtime record`, async () => {
        const t = setup();
        const res = await t.post(role, `/connection-tokens/${name}`, { value });
        expect(res.status).toBe(302);
        expect(location(res)).toBe(`${BASE}/connections`);
        expect(t.record.setCalls).toEqual([{ [name]: value }]);
      });

      it(`${role}: removes ${name} and any variable copy`, async () => {
        const t = setup([name]);
        const res = await t.post(role, `/connection-tokens/${name}/delete`);
        expect(res.status).toBe(302);
        expect(location(res)).toBe(`${BASE}/connections`);
        expect(await t.record.names()).toEqual([]);
        expect(t.envDeletes).toEqual([name]);
      });
    }

    it(`outsider: may neither set nor remove ${name}`, async () => {
      const t = setup([name]);
      const set = await t.post("outsider", `/connection-tokens/${name}`, {
        value,
      });
      expect(set.status).toBe(403);
      const del = await t.post("outsider", `/connection-tokens/${name}/delete`);
      expect(del.status).toBe(403);
      expect(t.record.setCalls).toEqual([]);
      expect(await t.record.names()).toEqual([name]);
      expect(t.envDeletes).toEqual([]);
      expect(t.envPatches).toEqual([]);
    });

    it(`${name}: replace and remove forms are shown when stored, with no value`, async () => {
      const t = setup([name]);
      for (const role of ALLOWED) {
        const html = await t.get(role);
        expect(html).toContain(`action="${setAction(name)}"`);
        expect(html).toContain(`action="${setAction(name)}/delete"`);
        expect(html).not.toContain(SENTINEL);
      }
    });

    it(`${name}: audits the name, never the value`, async () => {
      const t = setup();
      await t.post("member", `/connection-tokens/${name}`, { value });
      await t.post("member", `/connection-tokens/${name}/delete`);
      expect(t.events.map((e) => e.action)).toEqual([
        "agent.connection-token.set",
        "agent.connection-token.delete",
      ]);
      expect(JSON.stringify(t.events)).toContain(name);
      expect(JSON.stringify(t.events)).not.toContain(SENTINEL);
    });
  }

  it("unset chat and voice tokens have a set form and no remove form", async () => {
    const html = await setup().get("member");
    for (const name of [
      "SLACK_BOT_TOKEN",
      "SLACK_APP_TOKEN",
      "GROQ_API_KEY",
      "ELEVENLABS_API_KEY",
    ]) {
      expect(html).toContain(`action="${setAction(name)}"`);
      expect(html).not.toContain(`action="${setAction(name)}/delete"`);
    }
    // Source control is first set by the Add GitHub PAT action.
    expect(html).toContain("Add GitHub PAT");
    expect(html).not.toContain(`action="${setAction("GH_TOKEN")}`);
  });

  for (const [stored, missing] of [
    ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
    ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"],
  ] as const) {
    it(`only ${stored} left: Slack needs setup and both token forms stay reachable`, async () => {
      const t = setup(["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"]);
      const slackState = (html: string) =>
        html
          .slice(html.indexOf('data-connection="slack"'))
          .match(/data-state="([^"]+)"/)?.[1];
      const connectSlack = `action="${BASE}/connect-slack"`;
      const before = await t.get("member");
      expect(slackState(before)).toBe("ready");
      expect(before).not.toContain(connectSlack);

      await t.post("member", `/connection-tokens/${missing}/delete`);

      const html = await t.get("member");
      expect(slackState(html)).toBe("needs-setup");
      expect(html).toContain(connectSlack);
      expect(html).toContain(`action="${setAction(missing)}"`);
      expect(html).toContain(`action="${setAction(stored)}/delete"`);
    });
  }

  it("removing the source-control token no longer uses the variable route", async () => {
    const html = await setup(["GH_TOKEN"]).get("admin");
    const card = html.slice(
      html.indexOf('id="github-connection"'),
      html.indexOf('id="slack-connection"'),
    );
    expect(card).not.toContain(`${BASE}/envs/delete`);
  });

  it("setting the source-control token writes a variable copy for an agent that needs one", async () => {
    const t = setup();
    await t.post("member", "/connection-tokens/GH_TOKEN", {
      value: `ghp_${SENTINEL}`,
    });
    expect(t.envPatches).toEqual([{ GH_TOKEN: `ghp_${SENTINEL}` }]);
  });

  for (const [name, value] of [
    ["SLACK_BOT_TOKEN", `xapp-${SENTINEL}`],
    ["SLACK_APP_TOKEN", `xoxb-${SENTINEL}`],
    ["GROQ_API_KEY", "   "],
    ["GH_TOKEN", ""],
  ] as const) {
    it(`rejects a wrong or empty ${name} without echoing it`, async () => {
      const t = setup();
      const res = await t.post("admin", `/connection-tokens/${name}`, {
        value,
      });
      expect(res.status).toBe(302);
      expect(location(res)).toContain("error=");
      expect(t.record.setCalls).toEqual([]);
      expect(t.envPatches).toEqual([]);
    });
  }

  for (const name of [
    "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
    "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
    "OTHER_KEY",
  ]) {
    it(`${name} cannot be set or removed here`, async () => {
      const t = setup([name]);
      const set = await t.post("admin", `/connection-tokens/${name}`, {
        value: SENTINEL,
      });
      expect(set.status).toBe(404);
      const del = await t.post("admin", `/connection-tokens/${name}/delete`);
      expect(del.status).toBe(404);
      expect(t.record.setCalls).toEqual([]);
      expect(await t.record.names()).toEqual([name]);
      expect(t.envDeletes).toEqual([]);
    });
  }
});
