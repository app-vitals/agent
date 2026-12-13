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
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

const d = new Date("2024-01-01");
let cookie: string;
beforeAll(async () => {
  cookie = await makeSessionCookie();
});

const registry = {
  id: "reg1",
  name: "main",
  host: "registry.example.com",
  repositoryPrefix: null,
  hasCredential: true,
};
const image = (id: string, base: string) => ({
  id,
  registryId: "reg1",
  repository: "my-org/agent",
  tag: id,
  digest: `sha256:${"b".repeat(64)}`,
  resolvedAt: null,
  scanStatus: "not_scanned",
  platformBaseVersion: base,
});

function build(opts: { patchStatus?: number; warning?: string } = {}) {
  const patches: unknown[] = [];
  const imagePaths: string[] = [];
  const base = makeMockDeps();
  const app = createAdminUIApp(
    makeMockDeps({
      latestPlatformVersion: "1.4.0",
      accountImagesApi: async (path: string) => {
        imagePaths.push(path);
        return path.endsWith("/registries")
          ? Response.json({ registries: [registry] })
          : Response.json({
              images: [image("old", "1.2.0"), image("new", "1.4.0")],
            });
      },
      agentsApi: async (_path: string, init?: RequestInit) => {
        patches.push(JSON.parse(String(init?.body)));
        return opts.patchStatus
          ? Response.json(
              { error: "imageId must name an image" },
              { status: opts.patchStatus },
            )
          : Response.json({
              ok: true,
              ...(opts.warning ? { warning: opts.warning } : {}),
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
  return { app, patches, imagePaths };
}

const post = (app: ReturnType<typeof build>["app"], imageId: string) =>
  app.request(`/admin/agents/${AGENT_ID}/image`, {
    method: "POST",
    headers: {
      cookie: `admin_session=${cookie.replace(/^admin_session=/, "")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ imageId }).toString(),
  });

describe("agent image selector", () => {
  it("renders the account's images with the assigned one selected and drift flagged", async () => {
    const { app, imagePaths } = build();
    const res = await app.request(`/admin/agents/${AGENT_ID}/configuration`, {
      headers: {
        cookie: `admin_session=${cookie.replace(/^admin_session=/, "")}`,
      },
    });
    const html = await res.text();
    expect(html).toContain('id="agent-image-card"');
    expect(html).toMatch(/value="old" selected/);
    expect(html).toContain('value="new"');
    expect(html.match(/data-drift="behind"/g)).toHaveLength(1);
    expect(imagePaths.every((p) => p.startsWith("/accounts/acct-1/"))).toBe(
      true,
    );
  });

  it("assigns and clears the image through the agents API", async () => {
    const { app, patches } = build();
    const res = await post(app, "new");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("agent_image_saved");
    await post(app, "");
    expect(patches).toEqual([{ imageId: "new" }, { imageId: null }]);
  });

  it("surfaces an API rejection (another account's image) as an error", async () => {
    const { app } = build({ patchStatus: 422 });
    const res = await post(app, "foreign");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("error=");
  });
});

describe("agent image apply warning", () => {
  it("carries the API warning to the configuration page when the image was saved but not applied", async () => {
    const warning = "image updated, but reconciling the agent workload failed";
    const { app } = build({ warning });
    const res = await post(app, "new");
    const location = res.headers.get("location") ?? "";
    expect(res.status).toBe(302);
    expect(location).toContain("success=agent_image_saved");
    expect(new URL(location, "http://x").searchParams.get("warning")).toBe(
      warning,
    );
  });

  it("adds no warning parameter when the image was applied", async () => {
    const { app } = build();
    const res = await post(app, "new");
    expect(res.headers.get("location")).not.toContain("warning=");
  });
});
