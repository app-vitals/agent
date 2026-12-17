/**
 * admin/src/account-images-owner.smoke.test.ts
 * Allow/deny matrix for registries and images across the API and the settings
 * pages: platform admin, owner of the account, owner of another account and a
 * plain member. Real session cookies through the real API app; in-memory
 * services, no DB, no network. No credential may appear in any body or page.
 */

import { describe, expect, it } from "bun:test";
import { type Context, Hono } from "hono";
import { sign } from "hono/jwt";
import { AccountImageRegistration } from "./account-image-registration.ts";
import { createAccountImagesApp } from "./account-images-api.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import { registerAdminImagesRoutes } from "./admin-ui-images.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import type { CallerScope } from "./caller-scope.ts";
import {
  FakeImages,
  FakeRegistries,
  makeResolveDouble,
} from "./test-support/fake-account-images.ts";

const SECRET = "images-owner-smoke-secret-32-bytes!";
const PULL_SECRET = "made-up-pull-secret-value";
const CREDENTIAL = `puller:${PULL_SECRET}`;
const OWN = "acct-1";
const OTHER = "acct-2";

type Persona = "admin" | "owner" | "otherOwner" | "member";

const EMAILS: Record<Persona, string> = {
  admin: "admin@example.com",
  owner: "owner@example.com",
  otherOwner: "other-owner@example.com",
  member: "member@example.com",
};

const SCOPES: Record<Persona, CallerScope> = {
  admin: { kind: "all" },
  owner: { kind: "scoped", accountId: OWN, agentIds: [], role: "owner" },
  otherOwner: {
    kind: "scoped",
    accountId: OTHER,
    agentIds: [],
    role: "owner",
  },
  member: { kind: "scoped", accountId: OWN, agentIds: [], role: "member" },
};

async function cookieFor(p: Persona): Promise<string> {
  const token = await sign(
    {
      userId: `u-${p}`,
      email: EMAILS[p],
      isAdmin: p === "admin",
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SECRET,
    "HS256",
  );
  return `admin_session=${token}`;
}

const personaOfEmail = (email: string): Persona =>
  (Object.keys(EMAILS) as Persona[]).find((p) => EMAILS[p] === email) ??
  "member";

function setup() {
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
    sessionSecret: SECRET,
    adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    agentTokenService: { validate: async () => null } as never,
    isAdminSession: ({ isAdmin }) => isAdmin === true,
    callerScopeResolver: async (email) => SCOPES[personaOfEmail(email)],
  });
  const ui = new Hono<AdminUIEnv>();
  registerAdminImagesRoutes(ui, {
    requireAuth: (async (c: Context<AdminUIEnv>, next: () => Promise<void>) => {
      const p = personaOfEmail(
        (c.req.header("x-test-user") ?? EMAILS.member) as string,
      );
      c.set("userEmail", EMAILS[p]);
      c.set("isAdmin", p === "admin");
      await next();
    }) as never,
    accounts: {
      listWithCounts: async () => [
        { id: OWN, name: "Account One" },
        { id: OTHER, name: "Account Two" },
      ],
    } as never,
    callerScopeResolver: async (email) => SCOPES[personaOfEmail(email)],
    html: (content, o) =>
      new Response(content, {
        status: o?.status ?? 200,
        headers: { "Content-Type": "text/html" },
      }),
    // The page forwards the caller's cookie, so the API sees the real session.
    api: (path, init) => api.request(path, init),
  });
  return { api, ui, registries, images };
}

async function apiCall(
  s: ReturnType<typeof setup>,
  p: Persona,
  method: string,
  path: string,
  body?: unknown,
) {
  return s.api.request(path, {
    method,
    headers: {
      cookie: await cookieFor(p),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function pageCall(
  s: ReturnType<typeof setup>,
  p: Persona,
  method: string,
  path: string,
  fields?: Record<string, string>,
) {
  return s.ui.request(path, {
    method,
    headers: {
      cookie: await cookieFor(p),
      "x-test-user": EMAILS[p],
      ...(fields
        ? { "Content-Type": "application/x-www-form-urlencoded" }
        : {}),
    },
    ...(fields ? { body: new URLSearchParams(fields).toString() } : {}),
  });
}

/** Seeds a registry (with credential) and an image for an account. */
async function seed(s: ReturnType<typeof setup>, accountId: string) {
  const reg = (await (
    await apiCall(s, "admin", "POST", `/accounts/${accountId}/registries`, {
      name: "main",
      host: "registry.example.com",
      credential: CREDENTIAL,
    })
  ).json()) as { id: string };
  const img = (await (
    await apiCall(s, "admin", "POST", `/accounts/${accountId}/images`, {
      registryId: reg.id,
      repository: "team/app",
      tag: "1.0.0",
    })
  ).json()) as { id: string };
  return { reg: reg.id, img: img.id };
}

const ALLOWED: Record<Persona, boolean> = {
  admin: true,
  owner: true,
  otherOwner: false,
  member: false,
};

describe("account registries and images API access matrix", () => {
  for (const persona of Object.keys(ALLOWED) as Persona[]) {
    it(`${persona}: ${ALLOWED[persona] ? "allowed" : "403"} on account ${OWN}, never a credential`, async () => {
      const s = setup();
      const ids = await seed(s, OWN);
      const ok = ALLOWED[persona];
      const base = `/accounts/${OWN}`;
      const reads: Array<[string, string]> = [
        ["GET", `${base}/registries`],
        ["GET", `${base}/images`],
        ["GET", `${base}/images/${ids.img}`],
      ];
      for (const [m, path] of reads) {
        const res = await apiCall(s, persona, m, path);
        expect(`${m} ${path} ${res.status}`).toBe(
          `${m} ${path} ${ok ? 200 : 403}`,
        );
        const text = await res.text();
        expect(text).not.toContain(PULL_SECRET);
        expect(text).not.toContain(CREDENTIAL);
      }
      const created = await apiCall(s, persona, "POST", `${base}/registries`, {
        name: "second",
        host: "other.example.com",
        credential: CREDENTIAL,
      });
      expect(created.status).toBe(ok ? 201 : 403);
      expect(await created.text()).not.toContain(PULL_SECRET);
      const updated = await apiCall(
        s,
        persona,
        "PUT",
        `${base}/registries/${ids.reg}/credential`,
        { credential: "rotated-made-up-secret" },
      );
      expect(updated.status).toBe(ok ? 200 : 403);
      expect(await updated.text()).not.toContain("rotated-made-up-secret");
      const registered = await apiCall(s, persona, "POST", `${base}/images`, {
        registryId: ids.reg,
        repository: "team/app",
        tag: "2.0.0",
      });
      expect(registered.status).toBe(ok ? 201 : 403);
      const resolved = await apiCall(
        s,
        persona,
        "POST",
        `${base}/images/${ids.img}/re-resolve`,
      );
      expect(resolved.status).toBe(ok ? 200 : 403);
      const delImg = await apiCall(
        s,
        persona,
        "DELETE",
        `${base}/images/${ids.img}`,
      );
      expect(delImg.status).toBe(ok ? 204 : 403);
      // The registry still has the 2.0.0 image, so delete is refused (409) when
      // allowed, never a 403 for an allowed caller.
      const delReg = await apiCall(
        s,
        persona,
        "DELETE",
        `${base}/registries/${ids.reg}`,
      );
      expect(delReg.status).toBe(ok ? 409 : 403);
    });
  }

  it("an owner is denied every route on another account and nothing changes", async () => {
    const s = setup();
    const ids = await seed(s, OTHER);
    const snapshot = () =>
      JSON.stringify([[...s.registries.rows], [...s.images.rows]]);
    const before = snapshot();
    const base = `/accounts/${OTHER}`;
    const attempts: Array<[string, string, unknown?]> = [
      ["GET", `${base}/registries`],
      ["POST", `${base}/registries`, { name: "x", host: "h.example.com" }],
      ["PUT", `${base}/registries/${ids.reg}/credential`, { credential: "x" }],
      ["DELETE", `${base}/registries/${ids.reg}`],
      ["GET", `${base}/images`],
      ["GET", `${base}/images/${ids.img}`],
      [
        "POST",
        `${base}/images`,
        { registryId: ids.reg, repository: "team/app", tag: "9" },
      ],
      ["POST", `${base}/images/${ids.img}/re-resolve`],
      ["DELETE", `${base}/images/${ids.img}`],
    ];
    for (const [m, path, body] of attempts) {
      const res = await apiCall(s, "owner", m, path, body);
      expect(`${m} ${path} ${res.status}`).toBe(`${m} ${path} 403`);
    }
    expect(snapshot()).toBe(before);
  });

  it("a bearer key that is not an admin or platform reader stays denied", async () => {
    const s = setup();
    const res = await s.api.request(`/accounts/${OWN}/registries`, {
      headers: { Authorization: "Bearer not-a-key" },
    });
    expect(res.status).toBe(401);
  });

  it("no credentials is 401", async () => {
    const s = setup();
    expect((await s.api.request(`/accounts/${OWN}/registries`)).status).toBe(
      401,
    );
  });
});

describe("registries and images pages access matrix", () => {
  const REG = "/admin/settings/registries";
  const IMG = "/admin/settings/images";

  for (const persona of Object.keys(ALLOWED) as Persona[]) {
    it(`${persona}: pages ${ALLOWED[persona] ? "render" : "403"} with no credential`, async () => {
      const s = setup();
      await seed(s, OWN);
      const ok = ALLOWED[persona];
      const q = `?accountId=${OWN}`;
      for (const path of [REG, IMG]) {
        const res = await pageCall(s, persona, "GET", `${path}${q}`);
        expect(res.status).toBe(ok ? 200 : 403);
        const html = await res.text();
        expect(html).not.toContain(PULL_SECRET);
        if (ok) expect(html).toContain("registry.example.com");
      }
      const add = await pageCall(s, persona, "POST", REG, {
        accountId: OWN,
        name: "page-added",
        host: "page.example.com",
        credential: CREDENTIAL,
      });
      expect(add.status).toBe(ok ? 302 : 403);
      expect(add.headers.get("location") ?? "").not.toContain(PULL_SECRET);
      expect(
        [...s.registries.rows.values()].some((r) => r.name === "page-added"),
      ).toBe(ok);
    });
  }

  it("an owner naming another account on a page or form is 403 and changes nothing", async () => {
    const s = setup();
    const ids = await seed(s, OTHER);
    const before = JSON.stringify([...s.registries.rows]);
    expect(
      (await pageCall(s, "owner", "GET", `${REG}?accountId=${OTHER}`)).status,
    ).toBe(403);
    expect(
      (await pageCall(s, "owner", "GET", `${IMG}?account=${OTHER}`)).status,
    ).toBe(403);
    const forms: Array<[string, Record<string, string>]> = [
      [REG, { accountId: OTHER, name: "x", host: "h.example.com" }],
      [
        `${REG}/${ids.reg}/credential`,
        { accountId: OTHER, credential: "rotated-made-up-secret" },
      ],
      [`${REG}/${ids.reg}/credential/clear`, { accountId: OTHER }],
      [`${REG}/${ids.reg}/delete`, { accountId: OTHER }],
      [
        IMG,
        {
          accountId: OTHER,
          registryId: ids.reg,
          repository: "team/app",
          tag: "9",
        },
      ],
      [`${IMG}/${ids.img}/re-resolve`, { accountId: OTHER }],
      [`${IMG}/${ids.img}/delete`, { accountId: OTHER }],
    ];
    for (const [path, fields] of forms) {
      const res = await pageCall(s, "owner", "POST", path, fields);
      expect(`${path} ${res.status}`).toBe(`${path} 403`);
    }
    expect(JSON.stringify([...s.registries.rows])).toBe(before);
    expect(s.images.rows.size).toBe(1);
  });

  it("an owner adds, updates, clears and deletes through the pages", async () => {
    const s = setup();
    const added = await pageCall(s, "owner", "POST", REG, {
      accountId: OWN,
      name: "main",
      host: "registry.example.com",
      credential: CREDENTIAL,
    });
    expect(added.status).toBe(302);
    const id = [...s.registries.rows.keys()][0] as string;
    expect(
      (
        await pageCall(s, "owner", "POST", `${REG}/${id}/credential`, {
          credential: "rotated-made-up-secret",
        })
      ).status,
    ).toBe(302);
    expect(s.registries.rows.get(id)?.credential).toBe(
      "rotated-made-up-secret",
    );
    expect(
      (await pageCall(s, "owner", "POST", `${REG}/${id}/credential/clear`, {}))
        .status,
    ).toBe(302);
    expect(
      (
        await pageCall(s, "owner", "POST", IMG, {
          registryId: id,
          repository: "team/app",
          tag: "1.0.0",
        })
      ).status,
    ).toBe(302);
    const imgId = [...s.images.rows.keys()][0] as string;
    expect(
      (await pageCall(s, "owner", "POST", `${IMG}/${imgId}/re-resolve`, {}))
        .status,
    ).toBe(302);
    expect(
      (await pageCall(s, "owner", "POST", `${IMG}/${imgId}/delete`, {})).status,
    ).toBe(302);
    expect(
      (await pageCall(s, "owner", "POST", `${REG}/${id}/delete`, {})).status,
    ).toBe(302);
    expect(s.registries.rows.size).toBe(0);
  });
});
