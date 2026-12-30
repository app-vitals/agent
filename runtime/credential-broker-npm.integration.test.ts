/**
 * runtime/credential-broker-npm.integration.test.ts
 * The broker's npm route against two fixture registries on loopback: scoped
 * traffic reaches the private one with the token, everything else the public
 * one without it, over real sockets.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  type BrokerRoute,
  serveCredentialBroker,
} from "./credential-broker.ts";

const SECRET = "integration-fake-npm-token-5b7e";

interface Seen {
  path: string;
  authorization: string | null;
}

const TARBALL = new Uint8Array(256 * 1024).map((_, i) => i % 251);

/** Sends `TARBALL`, then holds the response open until `release` settles. */
function heldTarball(release: Promise<void>): Response {
  let sent = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(TARBALL);
          return;
        }
        await release;
        controller.enqueue(TARBALL);
        controller.close();
      },
    }),
  );
}

function registry(seen: Seen[], release: Promise<void>) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      seen.push({
        path: pathname,
        authorization: req.headers.get("authorization"),
      });
      if (pathname.endsWith("held.tgz")) return heldTarball(release);
      if (pathname.endsWith(".tgz")) return new Response(TARBALL);
      if (pathname.endsWith("redirected")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:1/elsewhere" },
        });
      }
      return Response.json({ path: pathname });
    },
  });
}

describe("credential broker npm route (integration)", () => {
  const privateSeen: Seen[] = [];
  const publicSeen: Seen[] = [];
  let priv: ReturnType<typeof registry>;
  let pub: ReturnType<typeof registry>;
  let broker: ReturnType<typeof serveCredentialBroker>;
  let base: string;
  let release: () => void;

  beforeEach(() => {
    privateSeen.length = 0;
    publicSeen.length = 0;
    const held = Promise.withResolvers<void>();
    release = held.resolve;
    priv = registry(privateSeen, held.promise);
    pub = registry(publicSeen, held.promise);
    const route: BrokerRoute = {
      name: "npm",
      kind: "npm",
      upstream: `http://127.0.0.1:${priv.port}/repo/`,
      policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
      credential: SECRET,
      npm: {
        scopes: ["@example-scope"],
        publicUpstream: `http://127.0.0.1:${pub.port}`,
      },
    };
    broker = serveCredentialBroker({
      routes: () => [route],
      port: 0,
      write: () => {},
    });
    base = `http://127.0.0.1:${broker.port}/npm`;
  });

  afterEach(async () => {
    release();
    await broker.stop();
    await priv.stop(true);
    await pub.stop(true);
  });

  const bytes = async (res: Response) =>
    new Uint8Array(await res.arrayBuffer());

  it("serves metadata and tarballs from the right registry", async () => {
    const meta = await fetch(`${base}/@example-scope%2fwidgets`);
    expect(await meta.json()).toEqual({
      path: "/repo/@example-scope%2fwidgets",
    });
    const tarball = await fetch(
      `${base}/@example-scope/widgets/-/widgets-1.0.0.tgz`,
    );
    expect(await bytes(tarball)).toEqual(TARBALL);
    // npm's host replacement keeps the private registry's path prefix.
    const prefixed = await fetch(
      `${base}/repo/@example-scope/widgets/-/widgets-1.0.0.tgz`,
    );
    expect(await bytes(prefixed)).toEqual(TARBALL);
    expect(privateSeen.map((s) => s.path)).toEqual([
      "/repo/@example-scope%2fwidgets",
      "/repo/@example-scope/widgets/-/widgets-1.0.0.tgz",
      "/repo/@example-scope/widgets/-/widgets-1.0.0.tgz",
    ]);
    expect(privateSeen.map((s) => s.authorization)).toEqual(
      Array(3).fill(`Bearer ${SECRET}`),
    );
    expect(publicSeen).toEqual([]);

    const open = await fetch(`${base}/widgets/-/widgets-1.0.0.tgz`, {
      headers: { authorization: "Bearer client" },
    });
    expect(await bytes(open)).toEqual(TARBALL);
    expect(publicSeen).toEqual([
      { path: "/widgets/-/widgets-1.0.0.tgz", authorization: null },
    ]);
    expect(privateSeen).toHaveLength(3);
  });

  it("streams a tarball before the registry has finished sending it", async () => {
    const res = await fetch(`${base}/@example-scope/widgets/-/held.tgz`, {
      signal: AbortSignal.timeout(3000),
    });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    // The registry is still held here, so a broker that buffers times out.
    let received = (await reader.read()).value?.length ?? 0;
    expect(received).toBeGreaterThan(0);
    release();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
    }
    expect(received).toBe(2 * TARBALL.length);
  });

  it("hands a redirect back instead of following it", async () => {
    const res = await fetch(`${base}/@example-scope/redirected`, {
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://127.0.0.1:1/elsewhere");
  });

  it("answers HEAD and refuses a write", async () => {
    const head = await fetch(`${base}/@example-scope%2fwidgets`, {
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    const put = await fetch(`${base}/@example-scope%2fwidgets`, {
      method: "PUT",
      body: "{}",
    });
    expect(put.status).toBe(403);
    expect(privateSeen).toHaveLength(1);
  });
});
