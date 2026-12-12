/**
 * admin/src/kubernetes-client-networking.unit.test.ts
 * Unit tests for the Service and NetworkPolicy methods
 * (KubernetesNetworkingClient) on HttpKubernetesClient (injected fetchFn) and
 * RecordedKubernetesClient. No I/O, no network.
 */

import { describe, expect, it } from "bun:test";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.ts";
import {
  HttpKubernetesClient,
  type KubernetesNetworkingClient,
  type KubernetesNetworkingObject,
  networkPolicyUrl,
  RecordedKubernetesClient,
  serviceUrl,
} from "./kubernetes-client.ts";

const apiServer = "https://kubernetes.default.svc";
const ns = "agents";

interface Captured {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

function makeHttp(
  status: number,
  respBody: unknown,
  cap: Captured = {},
): HttpKubernetesClient {
  const fetchFn = async (url: string | URL | Request, init?: RequestInit) => {
    cap.url = String(url);
    cap.method = init?.method;
    cap.headers = init?.headers as Record<string, string>;
    cap.body = init?.body as string | undefined;
    return new Response(
      respBody === undefined ? null : JSON.stringify(respBody),
      { status },
    );
  };
  return new HttpKubernetesClient({
    apiServer,
    token: "t",
    fetchFn: fetchFn as unknown as typeof fetch,
  });
}

function obj(kind: string, name: string): KubernetesNetworkingObject {
  return {
    apiVersion: kind === "Service" ? "v1" : "networking.k8s.io/v1",
    kind,
    metadata: { name, namespace: ns, labels: { app: "svc-a" } },
    spec: {},
  };
}

describe("serviceUrl / networkPolicyUrl", () => {
  it("builds core-group service URLs", () => {
    expect(serviceUrl(apiServer, ns)).toBe(
      `${apiServer}/api/v1/namespaces/agents/services`,
    );
    expect(serviceUrl(`${apiServer}/`, ns, "x")).toBe(
      `${apiServer}/api/v1/namespaces/agents/services/x`,
    );
  });
  it("builds networking.k8s.io networkpolicy URLs", () => {
    expect(networkPolicyUrl(apiServer, ns)).toBe(
      `${apiServer}/apis/networking.k8s.io/v1/namespaces/agents/networkpolicies`,
    );
    expect(networkPolicyUrl(apiServer, ns, "x")).toBe(
      `${apiServer}/apis/networking.k8s.io/v1/namespaces/agents/networkpolicies/x`,
    );
  });
});

const cases = [
  {
    label: "Service",
    kind: "Service",
    url: serviceUrl,
    create: (c: KubernetesNetworkingClient, m: KubernetesNetworkingObject) =>
      c.createService(ns, m),
    get: (c: KubernetesNetworkingClient, n: string) => c.getService(ns, n),
    list: (c: KubernetesNetworkingClient, sel?: string) =>
      c.listServices(ns, sel),
    patch: (c: KubernetesNetworkingClient, n: string, p: object) =>
      c.patchService(ns, n, p),
    del: (c: KubernetesNetworkingClient, n: string) => c.deleteService(ns, n),
  },
  {
    label: "NetworkPolicy",
    kind: "NetworkPolicy",
    url: networkPolicyUrl,
    create: (c: KubernetesNetworkingClient, m: KubernetesNetworkingObject) =>
      c.createNetworkPolicy(ns, m),
    get: (c: KubernetesNetworkingClient, n: string) =>
      c.getNetworkPolicy(ns, n),
    list: (c: KubernetesNetworkingClient, sel?: string) =>
      c.listNetworkPolicies(ns, sel),
    patch: (c: KubernetesNetworkingClient, n: string, p: object) =>
      c.patchNetworkPolicy(ns, n, p),
    del: (c: KubernetesNetworkingClient, n: string) =>
      c.deleteNetworkPolicy(ns, n),
  },
];

for (const t of cases) {
  describe(`HttpKubernetesClient ${t.label}`, () => {
    it("create POSTs the manifest as JSON", async () => {
      const cap: Captured = {};
      const m = obj(t.kind, "a");
      const out = await t.create(makeHttp(201, m, cap), m);
      expect(cap.method).toBe("POST");
      expect(cap.url).toBe(t.url(apiServer, ns));
      expect(cap.headers?.["Content-Type"]).toBe("application/json");
      expect(cap.headers?.Authorization).toBe("Bearer t");
      expect(cap.body).toBe(JSON.stringify(m));
      expect(out.metadata.name).toBe("a");
    });

    it("create maps 409 to ConflictError", async () => {
      await expect(
        t.create(makeHttp(409, { message: "exists" }), obj(t.kind, "a")),
      ).rejects.toBeInstanceOf(ConflictError);
    });

    it("get GETs the named object; 404 -> NotFoundError", async () => {
      const cap: Captured = {};
      const out = await t.get(makeHttp(200, obj(t.kind, "a"), cap), "a");
      expect(cap.method).toBe("GET");
      expect(cap.url).toBe(t.url(apiServer, ns, "a"));
      expect(out.metadata.name).toBe("a");
      await expect(t.get(makeHttp(404, {}), "a")).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });

    it("list sends the encoded labelSelector and returns items", async () => {
      const cap: Captured = {};
      const items = [obj(t.kind, "a"), obj(t.kind, "b")];
      const out = await t.list(
        makeHttp(200, { items }, cap),
        "app=svc-a,x in (1,2)",
      );
      expect(cap.method).toBe("GET");
      expect(cap.url).toBe(
        `${t.url(apiServer, ns)}?labelSelector=${encodeURIComponent("app=svc-a,x in (1,2)")}`,
      );
      expect(out.map((o) => o.metadata.name)).toEqual(["a", "b"]);
    });

    it("list without a selector has no query string", async () => {
      const cap: Captured = {};
      await t.list(makeHttp(200, { items: [] }, cap));
      expect(cap.url).toBe(t.url(apiServer, ns));
    });

    it("list tolerates a missing items field", async () => {
      expect(await t.list(makeHttp(200, {}))).toEqual([]);
    });

    it("patch sends strategic-merge-patch+json and returns the object", async () => {
      const cap: Captured = {};
      const patch = { metadata: { labels: { env: "x" } } };
      const out = await t.patch(
        makeHttp(200, obj(t.kind, "a"), cap),
        "a",
        patch,
      );
      expect(cap.method).toBe("PATCH");
      expect(cap.url).toBe(t.url(apiServer, ns, "a"));
      expect(cap.headers?.["Content-Type"]).toBe(
        "application/strategic-merge-patch+json",
      );
      expect(cap.body).toBe(JSON.stringify(patch));
      expect(out.metadata.name).toBe("a");
      await expect(
        t.patch(makeHttp(404, {}), "a", patch),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it("delete sends DELETE and treats 404 as success", async () => {
      const cap: Captured = {};
      await t.del(makeHttp(200, {}, cap), "a");
      expect(cap.method).toBe("DELETE");
      expect(cap.url).toBe(t.url(apiServer, ns, "a"));
      await t.del(makeHttp(404, { message: "gone" }), "a");
    });

    it("delete still surfaces other errors", async () => {
      await expect(
        t.del(makeHttp(403, { message: "no" }), "a"),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  describe(`RecordedKubernetesClient ${t.label}`, () => {
    const fresh = () =>
      new RecordedKubernetesClient({ deployments: {}, secrets: {} });

    it("create/get round-trips; duplicate -> ConflictError", async () => {
      const c = fresh();
      await t.create(c, obj(t.kind, "a"));
      expect((await t.get(c, "a")).metadata.name).toBe("a");
      await expect(t.create(c, obj(t.kind, "a"))).rejects.toBeInstanceOf(
        ConflictError,
      );
    });

    it("get of a missing object -> NotFoundError", async () => {
      await expect(t.get(fresh(), "zz")).rejects.toBeInstanceOf(NotFoundError);
    });

    it("lists by equality label selector, namespace-scoped", async () => {
      const c = fresh();
      await t.create(c, obj(t.kind, "a"));
      const other = obj(t.kind, "b");
      other.metadata.labels = { app: "other" };
      await t.create(c, other);
      expect(
        (await t.list(c, "app=svc-a")).map((o) => o.metadata.name),
      ).toEqual(["a"]);
      expect((await t.list(c)).length).toBe(2);
      expect(await t.list(c, "app=nope")).toEqual([]);
    });

    it("patch merges labels; missing -> NotFoundError", async () => {
      const c = fresh();
      await t.create(c, obj(t.kind, "a"));
      const out = await t.patch(c, "a", { metadata: { labels: { env: "x" } } });
      expect(out.metadata.labels).toEqual({ app: "svc-a", env: "x" });
      await expect(t.patch(c, "zz", {})).rejects.toBeInstanceOf(NotFoundError);
    });

    it("delete removes the object and is idempotent", async () => {
      const c = fresh();
      await t.create(c, obj(t.kind, "a"));
      await t.del(c, "a");
      await t.del(c, "a");
      await expect(t.get(c, "a")).rejects.toBeInstanceOf(NotFoundError);
    });
  });
}
