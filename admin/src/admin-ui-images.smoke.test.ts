/**
 * admin/src/admin-ui-images.smoke.test.ts
 * Smoke tests for /admin/settings/registries and /admin/settings/images
 * (AENV-1.5) and the agent image selector, via app.request() over the real
 * account images API app with in-memory services. No DB, no network.
 */

import { describe, expect, it } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { AccountImageRegistration } from "./account-image-registration.ts";
import { createAccountImagesApp } from "./account-images-api.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import { registerAdminImagesRoutes } from "./admin-ui-images.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import {
  FAKE_DIGEST,
  FakeImages,
  FakeRegistries,
  makeResolveDouble,
} from "./test-support/fake-account-images.ts";

const SECRET = "made-up-pull-secret-value";

function setup(opts: { isAdmin?: boolean } = {}) {
  const images = new FakeImages();
  const registries = new FakeRegistries(images);
  const double = makeResolveDouble({});
  const api = createAccountImagesApp({
    registries,
    images,
    registration: new AccountImageRegistration({
      registries,
      images,
      resolveDigest: double.resolveDigest,
      fetch: async () => new Response(null),
    }),
    sessionSecret: "images-ui-smoke-secret-32-bytes!",
    adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    agentTokenService: { validate: async () => null } as never,
  });
  const app = new Hono<AdminUIEnv>();
  registerAdminImagesRoutes(app, {
    requireAuth: (async (c, next) => {
      c.set("userEmail", "admin@x.com");
      c.set("isAdmin", opts.isAdmin ?? true);
      await next();
    }) as MiddlewareHandler<AdminUIEnv>,
    accounts: {
      listWithCounts: async () => [
        { id: "acct-1", name: "Acme" },
        { id: "acct-2", name: "Globex" },
      ],
    } as never,
    accountCookieName: "admin_account",
    latestVersion: "1.4.0",
    html: (content, o) =>
      new Response(content, {
        status: o?.status ?? 200,
        headers: { "Content-Type": "text/html" },
      }),
    api: (path, init) =>
      api.request(path, {
        ...init,
        headers: {
          ...(init?.headers ?? {}),
          Authorization: "Bearer tok-admin",
        },
      }),
  });
  return { app, registries, images };
}

const REG = "/admin/settings/registries";
const IMG = "/admin/settings/images";
const form = (fields: Record<string, string>) => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

async function addRegistry(app: Hono<AdminUIEnv>, accountId = "acct-1") {
  return app.request(
    REG,
    form({
      accountId,
      name: "main",
      host: "registry.example.com",
      credential: `puller:${SECRET}`,
    }),
  );
}

describe("registries page", () => {
  it("403s for a non-admin when no owner resolver is wired", async () => {
    const { app } = setup({ isAdmin: false });
    expect((await app.request(REG)).status).toBe(403);
    expect((await app.request(IMG)).status).toBe(403);
    expect((await addRegistry(app)).status).toBe(403);
  });

  it("adds a registry and never renders the credential", async () => {
    const { app, registries } = setup();
    const res = await addRegistry(app);
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location).not.toContain(SECRET);
    const html = await (await app.request(REG)).text();
    expect(html).toContain("registry.example.com");
    expect(html).toContain("stored");
    expect(html).not.toContain(SECRET);
    expect([...registries.rows.values()][0]?.credential).toBe(
      `puller:${SECRET}`,
    );
  });

  it("does not echo the credential when the API rejects the form", async () => {
    const { app } = setup();
    const dup = await app.request(
      REG,
      form({ accountId: "acct-1", name: "", host: "h", credential: SECRET }),
    );
    expect(dup.status).toBe(400);
    expect(await dup.text()).not.toContain(SECRET);
  });

  it("replaces and clears a credential, never rendering or redirecting it", async () => {
    const { app, registries } = setup();
    await addRegistry(app);
    const id = [...registries.rows.keys()][0] as string;
    const NEW = "rotated-made-up-secret";
    const set = await app.request(
      `${REG}/${id}/credential`,
      form({ accountId: "acct-1", credential: NEW }),
    );
    expect(set.status).toBe(302);
    const location = set.headers.get("location") ?? "";
    expect(location).toContain("registry-credential-updated");
    expect(location).not.toContain(NEW);
    expect(registries.rows.get(id)?.credential).toBe(NEW);
    const html = await (await app.request(REG)).text();
    expect(html).not.toContain(NEW);
    expect(html).toContain(`${REG}/${id}/credential/clear`);

    const cleared = await app.request(
      `${REG}/${id}/credential/clear`,
      form({ accountId: "acct-1" }),
    );
    expect(cleared.status).toBe(302);
    expect(cleared.headers.get("location")).toContain(
      "registry-credential-cleared",
    );
    expect(registries.rows.get(id)?.credential).toBeNull();
  });

  it("refuses an empty credential, another account's registry and non-admins", async () => {
    const { app, registries } = setup();
    await addRegistry(app);
    const id = [...registries.rows.keys()][0] as string;
    const empty = await app.request(
      `${REG}/${id}/credential`,
      form({ accountId: "acct-1", credential: "" }),
    );
    expect(empty.status).toBe(400);
    expect(registries.rows.get(id)?.credential).toBe(`puller:${SECRET}`);
    const cross = await app.request(
      `${REG}/${id}/credential`,
      form({ accountId: "acct-2", credential: "x" }),
    );
    expect(cross.status).toBe(404);
    expect(registries.rows.get(id)?.credential).toBe(`puller:${SECRET}`);
    const denied = setup({ isAdmin: false });
    expect(
      (
        await denied.app.request(
          `${REG}/x/credential`,
          form({ credential: "x" }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await denied.app.request(`${REG}/x/credential/clear`, form({}))).status,
    ).toBe(403);
  });

  it("scopes to the posted account and 404s an unknown one", async () => {
    const { app } = setup();
    await addRegistry(app, "acct-2");
    const first = await (await app.request(`${REG}?accountId=acct-1`)).text();
    expect(first).toContain("No registries yet");
    const other = await (await app.request(`${REG}?accountId=acct-2`)).text();
    expect(other).toContain("registry.example.com");
    expect((await addRegistry(app, "nope")).status).toBe(404);
  });
});

describe("images page", () => {
  it("adds an image, shows the digest and not scanned, and re-resolves", async () => {
    const { app, registries } = setup();
    await addRegistry(app);
    const registryId = [...registries.rows.keys()][0] as string;
    const add = await app.request(
      IMG,
      form({
        accountId: "acct-1",
        registryId,
        repository: "my-org/agent",
        tag: "1.2.3",
      }),
    );
    expect(add.status).toBe(302);
    const html = await (await app.request(`${IMG}?accountId=acct-1`)).text();
    expect(html).toContain(FAKE_DIGEST);
    expect(html).toContain("1.2.3");
    expect(html).toContain("not scanned");
    const imageId = /data-image-id="([^"]+)"/.exec(html)?.[1] as string;
    const again = await app.request(
      `${IMG}/${imageId}/re-resolve`,
      form({ accountId: "acct-1" }),
    );
    expect(again.status).toBe(302);
  });

  it("rejects another account's image and registry ids", async () => {
    const { app, registries } = setup();
    await addRegistry(app, "acct-2");
    const foreignReg = [...registries.rows.keys()][0] as string;
    const add = await app.request(
      IMG,
      form({
        accountId: "acct-1",
        registryId: foreignReg,
        repository: "my-org/agent",
        tag: "1",
      }),
    );
    expect(add.status).toBe(404);
    const del = await app.request(
      `${IMG}/someone-elses/delete`,
      form({ accountId: "acct-1" }),
    );
    expect(del.status).toBe(404);
    const delReg = await app.request(
      `${REG}/${foreignReg}/delete`,
      form({ accountId: "acct-1" }),
    );
    expect(delReg.status).toBe(404);
  });
});
