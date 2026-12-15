/**
 * admin/src/admin-ui-public-repo-fetch.smoke.test.ts
 * The admin-only public repo fetch switch on the agent Configuration page:
 * rendering for admins and members, and the form post that PATCHes the agents
 * API. The agents API is a stub; no DB, no network.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

function setup(opts: { publicRepoFetch?: boolean | null; apiOk?: boolean }) {
  const calls: { path: string; init?: RequestInit }[] = [];
  const base = makeMockDeps();
  const deps = makeMockDeps({
    agentService: {
      ...base.agentService,
      getDetail: async () => ({
        id: AGENT_ID,
        name: "Test Agent",
        slackId: "U123456",
        selfHosted: false,
        specialty: resolveDefaultSpecialtyName(),
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        repos: [],
        reviewAuthorAllowlist: [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: false,
        missingRequiredEnv: [],
        publicRepoFetch: opts.publicRepoFetch ?? null,
      }),
    },
    agentsApi: (path: string, init?: RequestInit) => {
      calls.push({ path, init });
      return new Response("{}", { status: opts.apiOk === false ? 500 : 200 });
    },
  } as never);
  return { app: createAdminUIApp(deps), calls };
}

describe("admin UI: public repo fetch switch", () => {
  let admin: string;
  let member: string;
  beforeAll(async () => {
    admin = await makeSessionCookie();
    member = await makeSessionCookie(
      undefined,
      "sub-2",
      "other@example.com",
      false,
    );
  });
  const get = (app: ReturnType<typeof setup>["app"], cookie: string) =>
    app.request(`/admin/agents/${AGENT_ID}/configuration`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
  const post = (
    app: ReturnType<typeof setup>["app"],
    cookie: string,
    fields: Record<string, string>,
  ) =>
    app.request(`/admin/agents/${AGENT_ID}/public-repo-fetch`, {
      method: "POST",
      headers: {
        Cookie: `admin_session=${cookie}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields),
    });

  it("renders the switch unchecked by default for an admin", async () => {
    const { app } = setup({});
    const html = await (await get(app, admin)).text();
    expect(html).toContain('id="public-repo-fetch-form"');
    expect(html).toMatch(/<input type="checkbox" id="publicRepoFetch"[^>]*>/);
    expect(html).not.toMatch(
      /<input type="checkbox" id="publicRepoFetch"[^>]*checked/,
    );
  });

  it("renders the switch checked when the override is on", async () => {
    const { app } = setup({ publicRepoFetch: true });
    const html = await (await get(app, admin)).text();
    expect(html).toMatch(
      /<input type="checkbox" id="publicRepoFetch"[^>]*checked/,
    );
  });

  it("hides the switch from a non-admin", async () => {
    const { app } = setup({ publicRepoFetch: true });
    const res = await get(app, member);
    const html = await res.text();
    expect(html).not.toContain("public-repo-fetch-form");
  });

  it("a checked post PATCHes true, an unchecked one false", async () => {
    const { app, calls } = setup({});
    const on = await post(app, admin, { publicRepoFetch: "true" });
    expect(on.status).toBe(302);
    expect(on.headers.get("location")).toContain(
      "success=public_repo_fetch_saved",
    );
    expect(calls.at(-1)?.path).toBe(`/agents/${AGENT_ID}`);
    expect(calls.at(-1)?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
      publicRepoFetch: true,
    });
    await post(app, admin, {});
    expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
      publicRepoFetch: false,
    });
  });

  it("a failed API call redirects with an error", async () => {
    const { app } = setup({ apiOk: false });
    const res = await post(app, admin, { publicRepoFetch: "true" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("error=");
  });

  it("a non-admin post is 403 and calls nothing", async () => {
    const { app, calls } = setup({});
    const res = await post(app, member, { publicRepoFetch: "true" });
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });
});
