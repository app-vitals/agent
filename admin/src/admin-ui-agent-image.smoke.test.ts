/**
 * admin/src/admin-ui-agent-image.smoke.test.ts
 * Smoke tests for the agent image selector (AENV-1.5) via app.request():
 * the card on the agent configuration section, and POST /image through the
 * agents API seam. In-memory doubles.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import type { CallerScope } from "./caller-scope.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

const d = new Date("2024-01-01");
let cookie: string;
beforeAll(async () => {
  cookie = await makeSessionCookie();
});

const image = (id: string, base: string) => ({
  id,
  registryHost: "registry.example.com",
  repository: "my-org/agent",
  tag: id,
  digest: `sha256:${"b".repeat(64)}`,
  digestState: "resolved",
  platformBaseVersion: base,
});

type Caller = "admin" | "owner" | "member" | "outsider";
const SCOPES: Record<Exclude<Caller, "admin">, CallerScope> = {
  owner: {
    kind: "scoped",
    accountId: "acct-1",
    agentIds: [AGENT_ID],
    role: "owner",
  },
  member: {
    kind: "scoped",
    accountId: "acct-1",
    agentIds: [AGENT_ID],
    role: "member",
  },
  outsider: {
    kind: "scoped",
    accountId: "acct-1",
    agentIds: ["other-agent"],
    role: "member",
  },
};

function build(
  opts: { patchStatus?: number; warning?: string; caller?: Caller } = {},
) {
  const caller = opts.caller ?? "admin";
  const patches: unknown[] = [];
  const apiPaths: string[] = [];
  const accountPaths: string[] = [];
  const base = makeMockDeps();
  const app = createAdminUIApp(
    makeMockDeps({
      latestPlatformVersion: "1.4.0",
      ...(caller === "admin"
        ? {}
        : { callerScopeResolver: async () => SCOPES[caller] }),
      accountImagesApi: async (path: string) => {
        accountPaths.push(path);
        return Response.json({ registries: [], images: [] });
      },
      agentsApi: async (path: string, init?: RequestInit) => {
        apiPaths.push(path);
        if (init?.method === "PATCH") {
          patches.push(JSON.parse(String(init.body)));
          return opts.patchStatus
            ? Response.json(
                { error: "imageId must name an image" },
                { status: opts.patchStatus },
              )
            : Response.json({
                ok: true,
                ...(opts.warning ? { warning: opts.warning } : {}),
              });
        }
        return Response.json({
          images: [image("old", "1.2.0"), image("new", "1.4.0")],
        });
      },
      agentService: {
        ...base.agentService,
        getDetail: async () => ({
          ...(await base.agentService.getDetail(AGENT_ID)),
          id: AGENT_ID,
          name: "Test Agent",
          slackId: null,
          selfHosted: false,
          specialty: resolveDefaultSpecialtyName(),
          createdAt: d,
          updatedAt: d,
          repos: [],
          reviewAuthorAllowlist: [],
          patchAuthorAllowlist: [],
          restrictSlackToMembers: false,
          missingRequiredEnv: [],
          accountId: "acct-1",
          imageId: "old",
        }),
      },
    }),
  );
  const callerCookie = async () =>
    caller === "admin"
      ? cookie
      : await makeSessionCookie(undefined, "sub", "member@example.com", false);
  return { app, patches, apiPaths, accountPaths, callerCookie };
}

const post = async (b: ReturnType<typeof build>, imageId: string) =>
  b.app.request(`/admin/agents/${AGENT_ID}/image`, {
    method: "POST",
    headers: {
      cookie: `admin_session=${(await b.callerCookie()).replace(/^admin_session=/, "")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ imageId }).toString(),
  });

const getConfig = async (b: ReturnType<typeof build>) =>
  b.app.request(`/admin/agents/${AGENT_ID}/configuration`, {
    headers: {
      cookie: `admin_session=${(await b.callerCookie()).replace(/^admin_session=/, "")}`,
    },
  });

describe("agent image selector", () => {
  for (const caller of ["admin", "owner", "member"] as const) {
    it(`renders the agent's images with the assigned one selected and drift flagged for ${caller}, without account routes`, async () => {
      const b = build({ caller });
      const html = await (await getConfig(b)).text();
      expect(html).toContain('id="agent-image-card"');
      expect(html).toContain("Platform default");
      expect(html).toMatch(/value="old" selected/);
      expect(html).toContain('value="new"');
      expect(html.match(/data-drift="behind"/g)).toHaveLength(1);
      expect(b.apiPaths).toContain(`/agents/${AGENT_ID}/images`);
      expect(b.accountPaths).toEqual([]);
    });

    it(`assigns and clears the image for ${caller}, then shows the success message`, async () => {
      const b = build({ caller });
      const res = await post(b, "new");
      expect(res.status).toBe(302);
      const location = res.headers.get("location") ?? "";
      expect(location).toContain("agent_image_saved");
      await post(b, "");
      expect(b.patches).toEqual([{ imageId: "new" }, { imageId: null }]);
      const page = await b.app.request(location, {
        headers: {
          cookie: `admin_session=${(await b.callerCookie()).replace(/^admin_session=/, "")}`,
        },
      });
      expect(await page.text()).toContain("Agent image saved");
    });
  }

  it("hides the card from a caller who cannot configure the agent", async () => {
    const b = build({ caller: "outsider" });
    const res = await getConfig(b);
    expect(res.status).toBe(403);
    expect(b.apiPaths).toEqual([]);
  });

  it("returns 403 to a caller who cannot configure the agent and writes nothing", async () => {
    const b = build({ caller: "outsider" });
    const res = await post(b, "new");
    expect(res.status).toBe(403);
    expect(b.patches).toEqual([]);
  });

  for (const caller of ["admin", "owner", "member"] as const) {
    it(`surfaces an API rejection (another account's image) as an error for ${caller}`, async () => {
      const b = build({ patchStatus: 422, caller });
      const res = await post(b, "foreign");
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toContain("error=");
    });
  }
});

describe("agent image apply warning", () => {
  it("carries the API warning to the configuration page when the image was saved but not applied", async () => {
    const warning = "image updated, but reconciling the agent workload failed";
    const b = build({ warning });
    const res = await post(b, "new");
    const location = res.headers.get("location") ?? "";
    expect(res.status).toBe(302);
    expect(location).toContain("success=agent_image_saved");
    expect(new URL(location, "http://x").searchParams.get("warning")).toBe(
      warning,
    );
  });

  it("adds no warning parameter when the image was applied", async () => {
    const b = build();
    const res = await post(b, "new");
    expect(res.headers.get("location")).not.toContain("warning=");
  });
});
