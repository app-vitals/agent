/**
 * admin/src/account-images-api.smoke.test.ts
 * Smoke tests for the account registries and images API (AENV-1.3): in-process
 * app.request() over in-memory services and a registry-client double.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { AccountImageRegistration } from "./account-image-registration.ts";
import { createAccountImagesApp } from "./account-images-api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import {
  RegistryError,
  NotFoundError as RegistryImageNotFoundError,
} from "./registry-client.ts";
import {
  FAKE_DIGEST,
  FakeImages,
  FakeRegistries,
  makeResolveDouble,
  type ResolveBehaviour,
} from "./test-support/fake-account-images.ts";

const ADMIN_KEY = "admin-key";
const READER_KEY = "reader-key";
const OPS_KEY = "ops-key";
const AGENT_TOKEN = "agent-token";
const SECRET = "made-up-pull-secret-value";
const CREDENTIAL = `puller:${SECRET}`;

function build(behaviour: ResolveBehaviour = {}) {
  const images = new FakeImages();
  const registries = new FakeRegistries(images);
  const double = makeResolveDouble(behaviour);
  const app = createAccountImagesApp({
    registries,
    images,
    registration: new AccountImageRegistration({
      registries,
      images,
      resolveDigest: double.resolveDigest,
      fetch: async () => new Response(null),
    }),
    sessionSecret: "images-smoke-secret-32-bytes!!!!!",
    adminApiKeys: parseAdminApiKeys(
      `admin:${ADMIN_KEY}:*,reader:${READER_KEY}:platform.read,ops:${OPS_KEY}:platform.ops`,
    ),
    agentTokenService: {
      validate: async (t: string) =>
        t === AGENT_TOKEN ? { agentId: "agent-1" } : null,
    } as never,
  });
  // Records the audit detail staged by handlers (key matches audit-middleware).
  const audited: unknown[] = [];
  const outer = new Hono();
  outer.use("*", async (c, next) => {
    await next();
    audited.push(c.get("auditDetail" as never));
  });
  outer.route("/", app);
  const call = (
    method: string,
    path: string,
    body?: unknown,
    key: string | null = ADMIN_KEY,
  ) =>
    outer.request(path, {
      method,
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  return { call, registries, images, double, audited };
}

async function addRegistry(
  call: ReturnType<typeof build>["call"],
  over: Record<string, unknown> = {},
  accountId = "acc1",
) {
  const res = await call("POST", `/accounts/${accountId}/registries`, {
    name: "main",
    host: "ghcr.io",
    credential: CREDENTIAL,
    ...over,
  });
  return (await res.json()) as { id: string };
}

describe("account registries API", () => {
  it("creates, lists and deletes registries, never returning the credential", async () => {
    const { call } = build();
    const createRes = await call("POST", "/accounts/acc1/registries", {
      name: "main",
      host: "ghcr.io",
      credential: CREDENTIAL,
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.hasCredential).toBe(true);

    const listRes = await call("GET", "/accounts/acc1/registries");
    const listText = await listRes.text();
    expect(listRes.status).toBe(200);
    expect(JSON.parse(listText).registries).toHaveLength(1);
    for (const text of [JSON.stringify(created), listText]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(CREDENTIAL);
    }

    expect(
      (await call("DELETE", `/accounts/acc1/registries/${created.id}`)).status,
    ).toBe(204);
    expect(
      await (await call("GET", "/accounts/acc1/registries")).json(),
    ).toEqual({
      registries: [],
    });
  });

  it("scopes registries to the account in the path", async () => {
    const { call } = build();
    const reg = await addRegistry(call);
    expect(
      await (await call("GET", "/accounts/acc2/registries")).json(),
    ).toEqual({ registries: [] });
    expect(
      (await call("DELETE", `/accounts/acc2/registries/${reg.id}`)).status,
    ).toBe(404);
  });

  it("refuses deleting a registry that has images", async () => {
    const { call } = build();
    const reg = await addRegistry(call);
    await call("POST", "/accounts/acc1/images", {
      registryId: reg.id,
      repository: "team/app",
      tag: "1.0.0",
    });
    expect(
      (await call("DELETE", `/accounts/acc1/registries/${reg.id}`)).status,
    ).toBe(409);
  });

  it("limits writes to admins and reads to admins or platform readers", async () => {
    const { call } = build();
    expect(
      (await call("GET", "/accounts/acc1/registries", undefined, READER_KEY))
        .status,
    ).toBe(200);
    expect(
      (
        await call(
          "POST",
          "/accounts/acc1/registries",
          { name: "x", host: "ghcr.io" },
          READER_KEY,
        )
      ).status,
    ).toBe(403);
    expect(
      (await call("GET", "/accounts/acc1/registries", undefined, null)).status,
    ).toBe(401);
  });

  it("refuses an agent token on every registry and image route, changing nothing", async () => {
    const { call, registries, images } = build();
    const reg = await addRegistry(call);
    const image = await (
      await call("POST", "/accounts/acc1/images", {
        registryId: reg.id,
        repository: "team/app",
        tag: "1.0.0",
      })
    ).json();
    const snapshot = () =>
      JSON.stringify([[...registries.rows], [...images.rows]]);
    const before = snapshot();
    const attempts: Array<[string, string, unknown?]> = [
      ["GET", "/accounts/acc1/registries"],
      [
        "POST",
        "/accounts/acc1/registries",
        { name: "x", host: "ghcr.io", credential: CREDENTIAL },
      ],
      ["DELETE", `/accounts/acc1/registries/${reg.id}`],
      ["GET", "/accounts/acc1/images"],
      ["GET", `/accounts/acc1/images/${image.id}`],
      [
        "POST",
        "/accounts/acc1/images",
        { registryId: reg.id, repository: "team/other", tag: "2.0.0" },
      ],
      ["DELETE", `/accounts/acc1/images/${image.id}`],
      ["POST", `/accounts/acc1/images/${image.id}/re-resolve`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await call(method, path, body, AGENT_TOKEN);
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`);
    }
    expect(snapshot()).toBe(before);
  });

  it("rejects an invalid body with 400", async () => {
    const { call } = build();
    expect(
      (await call("POST", "/accounts/acc1/registries", { host: "ghcr.io" }))
        .status,
    ).toBe(400);
  });
});

describe("registry credential update API", () => {
  const put = (
    call: ReturnType<typeof build>["call"],
    id: string,
    body: unknown,
    key: string | null = ADMIN_KEY,
    accountId = "acc1",
  ) =>
    call(
      "PUT",
      `/accounts/${accountId}/registries/${id}/credential`,
      body,
      key,
    );

  it("sets, replaces and clears the credential without returning it", async () => {
    const { call, registries } = build();
    const reg = await addRegistry(call, { credential: undefined });
    const NEW = "rotated-made-up-secret";
    for (const next of [NEW, "second-made-up-secret"]) {
      const res = await put(call, reg.id, { credential: next });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(JSON.parse(text).hasCredential).toBe(true);
      expect(text).not.toContain(next);
      expect(registries.rows.get(reg.id)?.credential).toBe(next);
    }
    const cleared = await put(call, reg.id, { credential: null });
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).hasCredential).toBe(false);
    expect(registries.rows.get(reg.id)?.credential).toBeNull();
  });

  it("refuses non-admins with 403 and changes nothing", async () => {
    const { call, registries } = build();
    const reg = await addRegistry(call);
    expect(
      (await put(call, reg.id, { credential: "x" }, READER_KEY)).status,
    ).toBe(403);
    expect(
      (await put(call, reg.id, { credential: null }, READER_KEY)).status,
    ).toBe(403);
    expect((await put(call, reg.id, { credential: "x" }, null)).status).toBe(
      401,
    );
    expect(registries.rows.get(reg.id)?.credential).toBe(CREDENTIAL);
  });

  it("404s another account's registry and rejects a bad body", async () => {
    const { call, registries } = build();
    const reg = await addRegistry(call);
    expect(
      (await put(call, reg.id, { credential: "x" }, ADMIN_KEY, "acc2")).status,
    ).toBe(404);
    expect((await put(call, reg.id, { credential: "" })).status).toBe(400);
    expect((await put(call, reg.id, {})).status).toBe(400);
    expect(registries.rows.get(reg.id)?.credential).toBe(CREDENTIAL);
  });

  it("stages an audit event with the key name but never the value", async () => {
    const { call, audited } = build();
    const reg = await addRegistry(call);
    audited.length = 0;
    const NEW = "audit-made-up-secret";
    await put(call, reg.id, { credential: NEW });
    await put(call, reg.id, { credential: null });
    const text = JSON.stringify(audited);
    expect(text).toContain("credential");
    expect(text).not.toContain(NEW);
    expect(text).not.toContain(SECRET);
  });
});

describe("account images API", () => {
  it("registers an image, storing the resolved digest and entered tag", async () => {
    const { call, double } = build();
    const reg = await addRegistry(call);
    const res = await call("POST", "/accounts/acc1/images", {
      registryId: reg.id,
      repository: "team/app",
      tag: "1.0.0",
    });
    expect(res.status).toBe(201);
    const image = await res.json();
    expect(image).toMatchObject({
      accountId: "acc1",
      registryId: reg.id,
      repository: "team/app",
      tag: "1.0.0",
      digest: FAKE_DIGEST,
      scanStatus: "not_scanned",
    });
    expect(image.resolvedAt).not.toBeNull();
    expect(double.calls).toHaveLength(1);
    expect(double.calls[0]).toMatchObject({
      registry: "ghcr.io",
      credential: { username: "puller", password: SECRET },
    });
    const list = await (await call("GET", "/accounts/acc1/images")).json();
    expect(list.images).toHaveLength(1);
    expect(
      (await call("GET", `/accounts/acc1/images/${image.id}`)).status,
    ).toBe(200);
  });

  it("rejects an image from a registry not on the account's list and stores nothing", async () => {
    const { call, images, double } = build();
    const foreign = await addRegistry(call, {}, "acc2");
    const unknown = await call("POST", "/accounts/acc1/images", {
      registryId: foreign.id,
      repository: "team/app",
      tag: "1.0.0",
    });
    expect(unknown.status).toBe(404);
    expect(images.rows.size).toBe(0);
    expect(double.calls).toHaveLength(0);
  });

  it("rejects a repository outside the registry's prefix", async () => {
    const { call, images } = build();
    const reg = await addRegistry(call, { repositoryPrefix: "team" });
    const res = await call("POST", "/accounts/acc1/images", {
      registryId: reg.id,
      repository: "other/app",
      tag: "1.0.0",
    });
    expect(res.status).toBe(422);
    expect(images.rows.size).toBe(0);
  });

  it("matches the registry's prefix on a path boundary, not a bare string prefix", async () => {
    const { call, images } = build();
    const reg = await addRegistry(call, { repositoryPrefix: "team" });
    const sibling = await call("POST", "/accounts/acc1/images", {
      registryId: reg.id,
      repository: "teamevil/app",
      tag: "1.0.0",
    });
    expect(sibling.status).toBe(422);
    expect(images.rows.size).toBe(0);
    const exact = await call("POST", "/accounts/acc1/images", {
      registryId: reg.id,
      repository: "team",
      tag: "1.0.0",
    });
    expect(exact.status).toBe(201);
    expect(images.rows.size).toBe(1);
  });

  it("stores nothing and leaks no credential when resolution fails", async () => {
    const cases: Array<[() => Error, number]> = [
      [
        () => new RegistryImageNotFoundError("ghcr.io", "team/app", "1.0.0"),
        422,
      ],
      [() => new RegistryError(`denied for ${CREDENTIAL}`, 401), 422],
      [() => new RegistryError(`boom ${CREDENTIAL}`, 500), 502],
      [() => new Error(`network ${CREDENTIAL}`), 502],
    ];
    for (const [fail, status] of cases) {
      const { call, images } = build({ fail });
      const reg = await addRegistry(call);
      const res = await call("POST", "/accounts/acc1/images", {
        registryId: reg.id,
        repository: "team/app",
        tag: "1.0.0",
      });
      const text = await res.text();
      expect(res.status).toBe(status);
      expect(text).not.toContain(SECRET);
      expect(images.rows.size).toBe(0);
    }
  });

  it("answers 409 for a duplicate image", async () => {
    const { call } = build();
    const reg = await addRegistry(call);
    const body = { registryId: reg.id, repository: "team/app", tag: "1.0.0" };
    await call("POST", "/accounts/acc1/images", body);
    expect((await call("POST", "/accounts/acc1/images", body)).status).toBe(
      409,
    );
  });

  it("re-resolves an image to the tag's current digest", async () => {
    let digest = FAKE_DIGEST;
    const { call } = build({ digest: () => digest });
    const reg = await addRegistry(call);
    const image = await (
      await call("POST", "/accounts/acc1/images", {
        registryId: reg.id,
        repository: "team/app",
        tag: "latest",
      })
    ).json();
    digest = `sha256:${"b".repeat(64)}`;
    const res = await call(
      "POST",
      `/accounts/acc1/images/${image.id}/re-resolve`,
    );
    expect(res.status).toBe(200);
    expect((await res.json()).digest).toBe(digest);
    expect(
      (await call("POST", `/accounts/acc2/images/${image.id}/re-resolve`))
        .status,
    ).toBe(404);
  });

  it("lets a platform.ops key re-resolve, and refuses a platform.read key", async () => {
    let digest = FAKE_DIGEST;
    const { call } = build({ digest: () => digest });
    const reg = await addRegistry(call);
    const image = await (
      await call("POST", "/accounts/acc1/images", {
        registryId: reg.id,
        repository: "team/app",
        tag: "latest",
      })
    ).json();
    const path = `/accounts/acc1/images/${image.id}/re-resolve`;
    digest = `sha256:${"c".repeat(64)}`;
    expect((await call("POST", path, undefined, READER_KEY)).status).toBe(403);
    const res = await call("POST", path, undefined, OPS_KEY);
    expect(res.status).toBe(200);
    expect((await res.json()).digest).toBe(digest);
  });

  it("refuses a platform.ops key on every other registry and image write", async () => {
    const { call, registries, images } = build();
    const reg = await addRegistry(call);
    const image = await (
      await call("POST", "/accounts/acc1/images", {
        registryId: reg.id,
        repository: "team/app",
        tag: "1.0.0",
      })
    ).json();
    const snapshot = () =>
      JSON.stringify([[...registries.rows], [...images.rows]]);
    const before = snapshot();
    const attempts: Array<[string, string, unknown?]> = [
      [
        "POST",
        "/accounts/acc1/registries",
        { name: "x", host: "ghcr.io", credential: CREDENTIAL },
      ],
      ["DELETE", `/accounts/acc1/registries/${reg.id}`],
      [
        "PUT",
        `/accounts/acc1/registries/${reg.id}/credential`,
        { credential: "x" },
      ],
      [
        "POST",
        "/accounts/acc1/images",
        { registryId: reg.id, repository: "team/other", tag: "2.0.0" },
      ],
      ["DELETE", `/accounts/acc1/images/${image.id}`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await call(method, path, body, OPS_KEY);
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`);
    }
    expect(snapshot()).toBe(before);
  });

  it("keeps the stored digest when a re-resolve fails", async () => {
    const { call, images, double } = build();
    const reg = await addRegistry(call);
    const image = await (
      await call("POST", "/accounts/acc1/images", {
        registryId: reg.id,
        repository: "team/app",
        tag: "latest",
      })
    ).json();
    double.fail = () => new Error(`down ${CREDENTIAL}`);
    const res = await call(
      "POST",
      `/accounts/acc1/images/${image.id}/re-resolve`,
    );
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain(SECRET);
    expect(images.rows.get(image.id)?.digest).toBe(FAKE_DIGEST);
  });

  it("deletes an image, refusing one assigned to an agent", async () => {
    const { call, images } = build();
    const reg = await addRegistry(call);
    const image = await (
      await call("POST", "/accounts/acc1/images", {
        registryId: reg.id,
        repository: "team/app",
        tag: "1.0.0",
      })
    ).json();
    images.assigned.add(image.id);
    expect(
      (await call("DELETE", `/accounts/acc1/images/${image.id}`)).status,
    ).toBe(409);
    images.assigned.clear();
    expect(
      (await call("DELETE", `/accounts/acc2/images/${image.id}`)).status,
    ).toBe(404);
    expect(
      (await call("DELETE", `/accounts/acc1/images/${image.id}`)).status,
    ).toBe(204);
  });

  it("never puts the credential in a log line", async () => {
    const logged: string[] = [];
    const orig = [console.error, console.info, console.log, console.warn];
    for (const k of ["error", "info", "log", "warn"] as const)
      console[k] = (...a: unknown[]) => logged.push(a.map(String).join(" "));
    try {
      const { call } = build({ fail: () => new Error(`x ${CREDENTIAL}`) });
      const reg = await addRegistry(call);
      await call("POST", "/accounts/acc1/images", {
        registryId: reg.id,
        repository: "team/app",
        tag: "1.0.0",
      });
    } finally {
      [console.error, console.info, console.log, console.warn] = orig;
    }
    expect(logged.join("\n")).not.toContain(SECRET);
  });

  it("never puts the credential in a staged audit event", async () => {
    const { call, audited } = build();
    const reg = await addRegistry(call);
    await call("POST", "/accounts/acc1/images", {
      registryId: reg.id,
      repository: "team/app",
      tag: "1.0.0",
    });
    const text = JSON.stringify(audited);
    expect(text).toContain("credential"); // the key name is recorded
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(CREDENTIAL);
  });
});
