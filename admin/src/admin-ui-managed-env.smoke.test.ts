/**
 * admin/src/admin-ui-managed-env.smoke.test.ts
 * The console env editor and the new-agent form refuse names managed
 * elsewhere and say where to set them; deleting a variable never touches the
 * runtime credential record. In-process, no DB.
 */

import { describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

function build(
  stored: Record<string, string> = {},
  storedSecretKeys: string[] = [],
  routes: unknown[] = [],
) {
  const recordWrites: string[] = [];
  const envPatches: Array<Record<string, string>> = [];
  const envSecretKeys: string[][] = [];
  const envDeletes: string[] = [];
  const deps = makeMockDeps({
    agentEnvService: {
      getByAgentId: async () => ({
        env: {},
        secretKeys: storedSecretKeys,
      }),
      getValue: async (_agentId: string, key: string) => stored[key] ?? null,
      upsert: async () => {},
      patch: async (
        _agentId: string,
        env: Record<string, string>,
        secretKeys?: Set<string>,
      ) => {
        envPatches.push(env);
        envSecretKeys.push([...(secretKeys ?? [])]);
      },
      deleteKey: async (_agentId: string, key: string) => {
        envDeletes.push(key);
      },
      getConfigBundle: async () => null,
    } as never,
    agentCredentialRouteService: { list: async () => routes } as never,
    agentRuntimeCredentialService: {
      set: async () => {
        recordWrites.push("set");
        return [];
      },
      delete: async () => {
        recordWrites.push("delete");
        return 0;
      },
      names: async () => [],
    },
  });
  return {
    app: createAdminUIApp(deps),
    recordWrites,
    envPatches,
    envSecretKeys,
    envDeletes,
  };
}

const post = async (
  b: ReturnType<typeof build>,
  path: string,
  fields: Record<string, string>,
) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  return b.app.request(path, {
    method: "POST",
    body: form,
    headers: { Cookie: `admin_session=${await makeSessionCookie()}` },
  });
};

/** The error carried by the redirect. */
const errorOf = (res: Response) =>
  new URL(
    res.headers.get("location") ?? "",
    "http://admin.test",
  ).searchParams.get("error") ?? "";

describe("console: names managed elsewhere", () => {
  it.each([
    ["SLACK_BOT_TOKEN", "Connections tab (Slack card)"],
    ["GH_TOKEN", "Connections tab (GitHub card)"],
    ["GROQ_API_KEY", "Connections tab (Voice card)"],
    ["SLACK_CLIENT_SECRET", "Slack app details"],
    ["CLAUDE_CODE_OAUTH_TOKEN", "Model sign-in"],
  ])("the env editor refuses %s and says where", async (key, where) => {
    const b = build();
    const res = await post(b, `/admin/agents/${AGENT_ID}/envs`, {
      key,
      value: "new-value",
      secret: "true",
    });
    expect(res.status).toBe(302);
    expect(errorOf(res)).toContain(key);
    expect(errorOf(res)).toContain(where);
    expect(errorOf(res)).not.toContain("new-value");
    expect(b.envPatches).toEqual([]);
    expect(b.recordWrites).toEqual([]);
  });

  it("the env editor refuses a name a route sets, unless unchanged", async () => {
    const b = build(
      { WIDGET_URL: "old-value" },
      [],
      [
        {
          name: "widgets",
          kind: "http",
          enabled: true,
          credentialSource: "literal",
          urlEnvVar: "WIDGET_URL",
        },
      ],
    );
    const path = `/admin/agents/${AGENT_ID}/envs`;
    const res = await post(b, path, { key: "WIDGET_URL", value: "new-value" });
    expect(res.status).toBe(302);
    expect(errorOf(res)).toContain("credential route widgets");
    expect(errorOf(res)).not.toContain("new-value");
    expect(b.envPatches).toEqual([]);

    const same = await post(b, path, { key: "WIDGET_URL", value: "old-value" });
    expect(errorOf(same)).toBe("");
    expect(b.envPatches).toEqual([{ WIDGET_URL: "old-value" }]);

    await post(b, `${path}/delete`, { key: "WIDGET_URL" });
    expect(b.envDeletes).toEqual(["WIDGET_URL"]);
  });

  it("saves a leftover sent unchanged", async () => {
    const b = build({ GH_TOKEN: "leftover-value" });
    const res = await post(b, `/admin/agents/${AGENT_ID}/envs`, {
      key: "GH_TOKEN",
      value: "leftover-value",
      secret: "true",
    });
    expect(errorOf(res)).toBe("");
    expect(b.envPatches).toEqual([{ GH_TOKEN: "leftover-value" }]);
    expect(b.recordWrites).toEqual([]);
  });

  it.each(["***", "leftover-value"])(
    "a secret leftover sent as %s with the box unticked stays secret",
    async (value) => {
      const b = build({ GH_TOKEN: "leftover-value" }, ["GH_TOKEN"]);
      const res = await post(b, `/admin/agents/${AGENT_ID}/envs`, {
        key: "GH_TOKEN",
        value,
      });
      expect(errorOf(res)).toBe("");
      expect(b.envPatches).toEqual([{ GH_TOKEN: "leftover-value" }]);
      expect(b.envSecretKeys).toEqual([["GH_TOKEN"]]);
    },
  );

  it("an unticked box still makes an ordinary variable readable", async () => {
    const b = build({ WIDGET_KEY: "v" }, ["WIDGET_KEY"]);
    await post(b, `/admin/agents/${AGENT_ID}/envs`, {
      key: "WIDGET_KEY",
      value: "v2",
    });
    expect(b.envSecretKeys).toEqual([[]]);
  });

  it.each(["GH_TOKEN", "SLACK_APP_TOKEN", "GROQ_API_KEY"])(
    "deleting a %s variable touches only the variable",
    async (key) => {
      const b = build();
      const res = await post(b, `/admin/agents/${AGENT_ID}/envs/delete`, {
        key,
      });
      expect(res.status).toBe(302);
      expect(b.envDeletes).toEqual([key]);
      expect(b.recordWrites).toEqual([]);
    },
  );

  it("the new-agent form refuses one in the env overrides", async () => {
    const b = build();
    const res = await post(b, "/admin/agents", {
      name: "New Agent",
      type: resolveDefaultSpecialtyName(),
      env: "GH_TOKEN=pat-fake",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/admin/agents/new?error=");
    expect(errorOf(res)).toContain("Connections tab (GitHub card)");
    expect(b.envPatches).toEqual([]);
    expect(b.recordWrites).toEqual([]);
  });
});
