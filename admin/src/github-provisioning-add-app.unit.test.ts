/**
 * admin/src/github-provisioning-add-app.unit.test.ts
 * Validation and provisioning for adding a GitHub App to an agent
 * (multi-github-apps 1.10). A local fake GitHub answers GET /app; a real RSA
 * key is generated so the app JWT is really signed.
 */

import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { sign } from "hono/jwt";
import { GithubProvisioningService } from "./github-provisioning-service.ts";

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const AGENT_ID = "agent-1";
const PEM = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

function make(opts: { githubStatus?: number } = {}) {
  const created: Array<Record<string, unknown>> = [];
  const envPatches: unknown[] = [];
  const requests: Array<{ url: string; auth: string | null }> = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    requests.push({
      url,
      auth: new Headers(init?.headers).get("Authorization"),
    });
    if (opts.githubStatus && opts.githubStatus !== 200) {
      return Response.json(
        { message: "Bad credentials" },
        { status: opts.githubStatus },
      );
    }
    return Response.json(
      url.includes("/app/installations")
        ? []
        : { permissions: { contents: "write" } },
    );
  }) as unknown as typeof fetch;
  const service = new GithubProvisioningService({
    githubAppClient: {
      exchangeManifestCode: async () => ({
        appId: "777",
        slug: "second-app",
        pem: PEM,
        clientId: "Iv1.second",
        clientSecret: "shh",
      }),
    } as never,
    agentService: {
      getDetail: async (id: string) => ({ id, name: "Agent" }),
    } as never,
    agentEnvService: {
      patch: async (...a: unknown[]) => envPatches.push(a),
      getByAgentId: async () => null,
    } as never,
    agentGitHubAppService: {
      getPrimary: async () => null,
      applyAppPatch: async () => null,
      create: async (_id: string, input: Record<string, unknown>) => {
        created.push(input);
        // Like the real service's view: never the key material.
        return { id: "row", appId: input.appId, slug: input.slug };
      },
    } as never,
    agentCronJobService: {} as never,
    sessionSecret: SESSION_SECRET,
    appBaseUrl: "https://example.com",
    secretEnvVars: new Set(),
    fetchFn,
  });
  return { service, created, envPatches, requests };
}

describe("addExistingApp", () => {
  it("rejects bad input before calling GitHub", async () => {
    const { service, requests, created } = make();
    for (const fields of [
      { appId: "abc", slug: "s", privateKey: PEM },
      { appId: "1", slug: "bad slug!", privateKey: PEM },
      { appId: "1", slug: "s", privateKey: "nope" },
      { appId: "1", slug: "s", privateKey: PEM, installationId: "x" },
    ]) {
      expect((await service.addExistingApp(AGENT_ID, fields)).ok).toBe(false);
    }
    expect(requests).toEqual([]);
    expect(created).toEqual([]);
  });

  it("validates the key by minting an app JWT, then stores a table row only", async () => {
    const { service, requests, created, envPatches } = make();
    const res = await service.addExistingApp(AGENT_ID, {
      appId: "42",
      slug: "my-app",
      privateKey: PEM,
      installationId: "9",
    });
    expect(res.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toEndWith("/app");
    expect(requests[0]?.auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(created).toEqual([
      {
        appId: "42",
        slug: "my-app",
        privateKey: PEM.trim(),
        installationId: "9",
      },
    ]);
    expect(envPatches).toEqual([]);
  });

  it("saves the App with a bad_key gap and never echoes the key when GitHub rejects it", async () => {
    const { service, created } = make({ githubStatus: 401 });
    const res = await service.addExistingApp(AGENT_ID, {
      appId: "42",
      slug: "my-app",
      privateKey: PEM,
    });
    expect(res).toMatchObject({ ok: true, gaps: [{ kind: "bad_key" }] });
    expect(JSON.stringify(res)).not.toContain("PRIVATE KEY");
    expect(created).toHaveLength(1);
  });

  it("rejects a PEM that is not a usable RSA key without calling GitHub", async () => {
    const { service, requests } = make();
    const res = await service.addExistingApp(AGENT_ID, {
      appId: "42",
      slug: undefined,
      privateKey:
        "-----BEGIN PRIVATE KEY-----\nbm9wZQ==\n-----END PRIVATE KEY-----",
    });
    expect(res.ok).toBe(false);
    expect(requests).toEqual([]);
  });
});

describe("manifest add flow", () => {
  const state = (addApp: boolean) => {
    const now = Math.floor(Date.now() / 1000);
    return sign(
      {
        agentId: AGENT_ID,
        githubOrg: "my-org",
        ...(addApp ? { addApp } : {}),
        iat: now,
        exp: now + 300,
      },
      SESSION_SECRET,
      "HS256",
    );
  };

  it("callback creates a table row and writes no env vars", async () => {
    const { service, created, envPatches } = make();
    const res = await service.completeConnect(
      await state(true),
      "code",
      AGENT_ID,
    );
    expect(res).toMatchObject({ outcome: "success", addApp: true });
    expect(created).toEqual([
      {
        appId: "777",
        slug: "second-app",
        clientId: "Iv1.second",
        clientSecret: "shh",
        privateKey: PEM,
      },
    ]);
    expect(envPatches).toEqual([]);
  });

  it("startAppAutoConnect for add is private by default and carries the add flag", async () => {
    const { service } = make();
    const res = await service.startAppAutoConnect(
      AGENT_ID,
      "my-org",
      { redirectUri: "https://x/cb", setupUrl: "https://x/s" },
      { addApp: true },
    );
    if (!res.ok) throw new Error("expected ok");
    expect(res.manifest.public).toBe(false);
    const read = await service.readProvisionState(res.provisionStateToken);
    expect(read).toMatchObject({ ok: true, state: { addApp: true } });
  });

  it("rejects an App name over GitHub's 34-character limit", async () => {
    const { service } = make();
    const res = await service.startAppAutoConnect(
      AGENT_ID,
      "my-org",
      { redirectUri: "a", setupUrl: "b" },
      { addApp: true, appName: "x".repeat(35) },
    );
    expect(res.ok).toBe(false);
  });
});
