/**
 * Smoke tests (app.request()) for SWI-17.3: Slack callback / app-token hand
 * off to the setup page, which auto-starts the carried GitHub App step.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import {
  AGENT_ID,
  makeFakeRuntimeCredentials,
  makeMockDeps,
  makeSessionCookie,
  SESSION_SECRET,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { signSetupResume } from "./setup-resume.ts";

const PROVISION_STATE_COOKIE = "slack_provision_state";

function makeApp(
  env: Record<string, string> = {},
  bundle = false,
  hasApp = false,
  recordNames: string[] = [],
) {
  return createAdminUIApp(
    makeMockDeps({
      agentRuntimeCredentialService: makeFakeRuntimeCredentials(recordNames),
      agentGitHubAppService: {
        getPrimary: async () =>
          hasApp
            ? { appId: "1", slug: null, clientId: null, installationId: null }
            : null,
        applyAppPatch: async () => null,
        create: async () => ({}) as never,
      } as never,
      agentEnvService: {
        getByAgentId: async () => ({ env, secretKeys: [] }),
        upsert: async () => {},
        patch: async () => {},
        deleteKey: async () => {},
        getConfigBundle: async () =>
          bundle
            ? { agentId: AGENT_ID, env, secretKeys: [], allowedTools: [] }
            : null,
      },
    }),
  );
}

async function slackState(extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return sign(
    {
      agentId: AGENT_ID,
      clientId: "c",
      clientSecret: "cs",
      signingSecret: "ss",
      appId: "A0123456789",
      iat: now,
      exp: now + 300,
      ...extra,
    },
    SESSION_SECRET,
    "HS256",
  );
}

/** Pull `name=value` for a Set-Cookie name out of a response (undefined if absent / cleared). */
function setCookieValue(res: Response, name: string): string | undefined {
  for (const h of res.headers.getSetCookie()) {
    const m = h.match(new RegExp(`^${name}=([^;]*)`));
    if (m?.[1]) return m[1];
  }
  return undefined;
}

describe("Slack -> setup hand-off (SWI-17.3)", () => {
  let admin: string;
  beforeAll(async () => {
    admin = await makeSessionCookie(SESSION_SECRET);
  });
  const headers = (extra = "") => ({
    Cookie: `admin_session=${admin}${extra}`,
  });
  const callback = async (
    app: ReturnType<typeof makeApp>,
    extra: Record<string, unknown>,
  ) =>
    app.request(
      `/admin/agents/${AGENT_ID}/connect-slack/callback?code=valid-oauth-code`,
      {
        headers: headers(
          `; ${PROVISION_STATE_COOKIE}=${await slackState(extra)}`,
        ),
        redirect: "manual",
      },
    );

  it("Slack-only callback keeps the xapp-token page and sets no setup_resume", async () => {
    const res = await callback(makeApp(), {});
    expect(res.status).toBe(200);
    expect((await res.text()).toLowerCase()).toContain("xapp");
    expect(setCookieValue(res, "setup_resume")).toBeUndefined();
  });

  it("Slack-only app-token completion keeps the terminal page", async () => {
    const res = await makeApp().request(
      `/admin/agents/${AGENT_ID}/connect-slack/app-token`,
      {
        method: "POST",
        body: new URLSearchParams({ xappToken: "xapp-1-TEST" }).toString(),
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          ...headers(),
        },
        redirect: "manual",
      },
    );
    expect(res.status).toBe(200);
  });

  it("a carried warning still surfaces on the auto-started manifest redirect page", async () => {
    const token = await signSetupResume(
      {
        agentId: AGENT_ID,
        githubOrg: "my-org",
        resumeGithub: true,
        warning: "GitHub was not connected — boom",
      },
      SESSION_SECRET,
    );
    const res = await makeApp().request(`/admin/agents/${AGENT_ID}/setup`, {
      headers: headers(`; setup_resume=${token}`),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("github-app-manifest-form");
    expect(body).toContain("GitHub was not connected — boom");
  });

  it("carried GitHub step: callback shows xapp form, app-token redirects to setup, setup auto-starts the manifest redirect", async () => {
    const app = makeApp();
    const cb = await callback(app, {
      githubOrg: "my-org",
      ghAppPublic: true,
      resumeGithub: true,
    });
    expect(cb.status).toBe(200);
    expect((await cb.text()).toLowerCase()).toContain("xapp");
    const resume = setCookieValue(cb, "setup_resume");
    expect(resume).toBeTruthy();

    const tok = await app.request(
      `/admin/agents/${AGENT_ID}/connect-slack/app-token`,
      {
        method: "POST",
        body: new URLSearchParams({ xappToken: "xapp-1-TEST" }).toString(),
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          ...headers(`; setup_resume=${resume}`),
        },
        redirect: "manual",
      },
    );
    expect(tok.status).toBe(302);
    expect(tok.headers.get("Location")).toBe(`/admin/agents/${AGENT_ID}/setup`);

    const setup = await app.request(`/admin/agents/${AGENT_ID}/setup`, {
      headers: headers(`; setup_resume=${resume}`),
    });
    expect(setup.status).toBe(200);
    const body = await setup.text();
    expect(body).toContain("github-app-manifest-form");
    expect(body).toContain("organizations/my-org/settings/apps/new");
    expect(body).toContain("&quot;public&quot;:true");
    expect(setCookieValue(setup, "github_provision_state")).toBeTruthy();
    expect(setup.headers.getSetCookie().join("\n")).toContain("setup_resume=;");
  });

  it("carried GitHub step on a Slack reinstall redirects straight to setup", async () => {
    const app = makeApp({}, false, false, [
      "SLACK_BOT_TOKEN",
      "SLACK_APP_TOKEN",
    ]);
    const cb = await callback(app, { githubOrg: "o", resumeGithub: true });
    expect(cb.status).toBe(302);
    expect(cb.headers.get("Location")).toBe(`/admin/agents/${AGENT_ID}/setup`);
    expect(setCookieValue(cb, "setup_resume")).toBeTruthy();
  });

  it("does not auto-start when GitHub is already connected", async () => {
    const resume = await signSetupResume(
      { agentId: AGENT_ID, githubOrg: "o", resumeGithub: true },
      SESSION_SECRET,
    );
    const res = await makeApp({}, false, true).request(
      `/admin/agents/${AGENT_ID}/setup`,
      { headers: headers(`; setup_resume=${resume}`) },
    );
    const body = await res.text();
    expect(body).not.toContain("github-app-manifest-form");
    expect(body).toContain("GitHub: connected");
  });

  it("an invalid org degrades to the checklist with a warning, not an error page", async () => {
    const resume = await signSetupResume(
      { agentId: AGENT_ID, githubOrg: "bad org!", resumeGithub: true },
      SESSION_SECRET,
    );
    const res = await makeApp().request(`/admin/agents/${AGENT_ID}/setup`, {
      headers: headers(`; setup_resume=${resume}`),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("GitHub: not connected");
    expect(body).toContain("GitHub was not connected");
  });

  it.each([
    ["garbage", "garbage"],
    ["wrong secret", "WRONG"],
    ["expired", "EXPIRED"],
    ["other agent", "OTHER"],
  ])(
    "a %s setup_resume cookie degrades to the plain checklist",
    async (_n, kind) => {
      const now = Math.floor(Date.now() / 1000);
      let token = "garbage";
      if (kind === "WRONG")
        token = await signSetupResume(
          { agentId: AGENT_ID, githubOrg: "o", resumeGithub: true },
          "other-secret",
        );
      if (kind === "EXPIRED")
        token = await sign(
          {
            agentId: AGENT_ID,
            githubOrg: "o",
            resumeGithub: true,
            exp: now - 5,
          },
          SESSION_SECRET,
          "HS256",
        );
      if (kind === "OTHER")
        token = await signSetupResume(
          { agentId: "someone-else", githubOrg: "o", resumeGithub: true },
          SESSION_SECRET,
        );
      const res = await makeApp().request(`/admin/agents/${AGENT_ID}/setup`, {
        headers: headers(`; setup_resume=${token}`),
      });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("GitHub: not connected");
      expect(body).not.toContain("github-app-manifest-form");
    },
  );

  it("ghConnectError still surfaces for a PAT-failure Slack flow (existing terminal behavior)", async () => {
    const cb = await callback(makeApp(), { ghConnectError: "bad pat" });
    expect(cb.status).toBe(200);
    expect(await cb.text()).toContain("bad pat");
  });

  it("a carried warning surfaces on the setup page", async () => {
    const resume = await signSetupResume(
      { agentId: AGENT_ID, warning: "GitHub was not connected — boom" },
      SESSION_SECRET,
    );
    const res = await makeApp().request(`/admin/agents/${AGENT_ID}/setup`, {
      headers: headers(`; setup_resume=${resume}`),
    });
    expect(await res.text()).toContain("GitHub was not connected — boom");
  });
});
