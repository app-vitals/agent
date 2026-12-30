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

function build(stored: Record<string, string> = {}) {
  const recordWrites: string[] = [];
  const envPatches: Array<Record<string, string>> = [];
  const envDeletes: string[] = [];
  const deps = makeMockDeps({
    agentEnvService: {
      getByAgentId: async () => ({ env: {}, secretKeys: [] }),
      getValue: async (_agentId: string, key: string) => stored[key] ?? null,
      upsert: async () => {},
      patch: async (_agentId: string, env: Record<string, string>) => {
        envPatches.push(env);
      },
      deleteKey: async (_agentId: string, key: string) => {
        envDeletes.push(key);
      },
      getConfigBundle: async () => null,
    } as never,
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
