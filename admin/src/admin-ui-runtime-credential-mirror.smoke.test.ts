/**
 * admin/src/admin-ui-runtime-credential-mirror.smoke.test.ts
 * The console env editor mirrors Slack token writes and deletes into the
 * runtime credential record (the runtime reads them from the record only, so a
 * missed mirror would leave the old value in force). The new-agent form mirrors
 * a GitHub PAT too. In-process, no DB.
 */

import { describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

function build() {
  const sets: Array<[string, Record<string, string>]> = [];
  const deletes: Array<[string, string[]]> = [];
  const envPatches: Array<[string, Record<string, string>]> = [];
  const envDeletes: Array<[string, string]> = [];
  const runtimeCredentials = {
    set: async (agentId: string, values: Record<string, string>) => {
      sets.push([agentId, values]);
      return [];
    },
    delete: async (agentId: string, names: readonly string[]) => {
      deletes.push([agentId, [...names]]);
      return names.length;
    },
    names: async () => [],
  };
  const deps = makeMockDeps({
    agentEnvService: {
      getByAgentId: async () => ({ env: {}, secretKeys: [] }),
      upsert: async () => {},
      patch: async (agentId: string, env: Record<string, string>) => {
        envPatches.push([agentId, env]);
      },
      deleteKey: async (agentId: string, key: string) => {
        envDeletes.push([agentId, key]);
      },
      getConfigBundle: async () => null,
    } as never,
    agentRuntimeCredentialService: runtimeCredentials,
  });
  return {
    app: createAdminUIApp(deps),
    sets,
    deletes,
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

describe("console env editor mirrors Slack tokens into the runtime record", () => {
  it("save of SLACK_BOT_TOKEN sets the record value", async () => {
    const b = build();
    const res = await post(b, `/admin/agents/${AGENT_ID}/envs`, {
      key: "SLACK_BOT_TOKEN",
      value: "xoxb-new",
      secret: "true",
    });
    expect(res.status).toBe(302);
    expect(b.envPatches).toEqual([[AGENT_ID, { SLACK_BOT_TOKEN: "xoxb-new" }]]);
    expect(b.sets).toEqual([[AGENT_ID, { SLACK_BOT_TOKEN: "xoxb-new" }]]);
    expect(b.deletes).toEqual([]);
  });

  it("delete of SLACK_APP_TOKEN deletes the record row", async () => {
    const b = build();
    const res = await post(b, `/admin/agents/${AGENT_ID}/envs/delete`, {
      key: "SLACK_APP_TOKEN",
    });
    expect(res.status).toBe(302);
    expect(b.envDeletes).toEqual([[AGENT_ID, "SLACK_APP_TOKEN"]]);
    expect(b.deletes).toEqual([[AGENT_ID, ["SLACK_APP_TOKEN"]]]);
    expect(b.sets).toEqual([]);
  });

  it("Remove GitHub PAT deletes a record value the env does not hold", async () => {
    const b = build();
    const res = await post(b, `/admin/agents/${AGENT_ID}/envs/delete`, {
      key: "GH_TOKEN",
    });
    expect(res.status).toBe(302);
    expect(b.deletes).toEqual([[AGENT_ID, ["GH_TOKEN"]]]);
  });

  it("a GH_TOKEN on the new-agent form reaches the record", async () => {
    const b = build();
    const res = await post(b, "/admin/agents", {
      name: "New Agent",
      type: resolveDefaultSpecialtyName(),
      env: "GH_TOKEN=pat-fake",
    });
    expect(res.status).toBe(302);
    expect(b.sets.map(([, values]) => values)).toEqual([
      { GH_TOKEN: "pat-fake" },
    ]);
  });

  it("save of a non-Slack key leaves the record untouched", async () => {
    const b = build();
    const res = await post(b, `/admin/agents/${AGENT_ID}/envs`, {
      key: "OTHER_KEY",
      value: "v",
    });
    expect(res.status).toBe(302);
    expect(b.envPatches).toHaveLength(1);
    expect(b.sets).toEqual([]);
    expect(b.deletes).toEqual([]);
  });
});
