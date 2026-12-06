/**
 * admin/src/mcp-oauth-ssrf.unit.test.ts
 * SSRF guard for OAuth discovery and token fetches: https only, private,
 * loopback, link-local and cloud-metadata addresses blocked (IPv4, IPv6 and
 * IPv4-mapped forms), every redirect hop re-checked, hop cap enforced.
 */

import { describe, expect, it } from "bun:test";
import {
  assertSafeUrl,
  isBlockedAddress,
  McpOAuthSsrfError,
  type SafeFetchDeps,
  safeFetch,
} from "./mcp-oauth-ssrf.ts";

const PUBLIC_V4 = "93.184.216.34";

function resolverFor(map: Record<string, string[]>) {
  return async (host: string): Promise<string[]> => {
    const hit = map[host];
    if (!hit) throw new Error("ENOTFOUND");
    return hit;
  };
}

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(
  responses: Array<(url: string) => Response>,
  calls: Call[] = [],
): typeof fetch {
  let i = 0;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const next = responses[i++];
    if (!next) throw new Error("unexpected fetch");
    return next(url);
  }) as typeof fetch;
}

function redirect(location: string, status = 302): () => Response {
  return () => new Response(null, { status, headers: { location } });
}

describe("isBlockedAddress", () => {
  const blocked = [
    "127.0.0.1",
    "127.1.2.3",
    "0.0.0.0",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "169.254.0.1",
    "100.64.0.1",
    "100.100.100.200",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fe80::1",
    "fc00::1",
    "fd00:ec2::254",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "::ffff:10.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b:1::808:808",
    "2002:7f00:1::",
    "::127.0.0.1",
    "0:0:0:0:0:ffff:7f00:0001",
    "fe80::1%eth0",
  ];
  for (const ip of blocked) {
    it(`blocks ${ip}`, () => {
      expect(isBlockedAddress(ip)).toBe(true);
    });
  }

  const allowed = [
    PUBLIC_V4,
    "8.8.8.8",
    "172.32.0.1",
    "100.128.0.1",
    "2606:4700:4700::1111",
    "::ffff:8.8.8.8",
  ];
  for (const ip of allowed) {
    it(`allows ${ip}`, () => {
      expect(isBlockedAddress(ip)).toBe(false);
    });
  }

  it("treats an unparseable address as blocked", () => {
    expect(isBlockedAddress("not-an-ip")).toBe(true);
    expect(isBlockedAddress("1.2.3")).toBe(true);
    expect(isBlockedAddress("1::2::3")).toBe(true);
  });
});

describe("assertSafeUrl", () => {
  const resolve = resolverFor({
    "auth.example.test": [PUBLIC_V4],
    "internal.example.test": ["10.1.2.3"],
    "mixed.example.test": [PUBLIC_V4, "fd00::1"],
    "metadata.example.test": ["169.254.169.254"],
  });

  it("accepts an https URL resolving to a public address", async () => {
    const url = await assertSafeUrl("https://auth.example.test/x", resolve);
    expect(url.href).toBe("https://auth.example.test/x");
  });

  it("rejects http", async () => {
    await expect(
      assertSafeUrl("http://auth.example.test/x", resolve),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
  });

  it("rejects other schemes and garbage", async () => {
    for (const u of ["file:///etc/passwd", "ftp://auth.example.test", "nope"]) {
      await expect(assertSafeUrl(u, resolve)).rejects.toBeInstanceOf(
        McpOAuthSsrfError,
      );
    }
  });

  it("rejects URLs with embedded credentials", async () => {
    await expect(
      assertSafeUrl("https://user:pw@auth.example.test/", resolve),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
  });

  it("rejects a host that resolves to a private address", async () => {
    await expect(
      assertSafeUrl("https://internal.example.test/", resolve),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
    await expect(
      assertSafeUrl("https://metadata.example.test/", resolve),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
  });

  it("rejects when any resolved address is blocked", async () => {
    await expect(
      assertSafeUrl("https://mixed.example.test/", resolve),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
  });

  it("rejects IP-literal hosts in blocked ranges, including normalized forms", async () => {
    for (const u of [
      "https://127.0.0.1/",
      "https://2130706433/",
      "https://0x7f.0.0.1/",
      "https://[::1]/",
      "https://[::ffff:127.0.0.1]/",
      "https://[::ffff:169.254.169.254]/",
      "https://[fe80::1]/",
      "https://169.254.169.254/latest/meta-data",
    ]) {
      await expect(assertSafeUrl(u, resolve)).rejects.toBeInstanceOf(
        McpOAuthSsrfError,
      );
    }
  });

  it("rejects localhost-style names without resolving them", async () => {
    let resolved = false;
    const spy = async () => {
      resolved = true;
      return [PUBLIC_V4];
    };
    await expect(
      assertSafeUrl("https://localhost/", spy),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
    await expect(
      assertSafeUrl("https://foo.localhost/", spy),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
    expect(resolved).toBe(false);
  });

  it("rejects a host that does not resolve or resolves to nothing", async () => {
    await expect(
      assertSafeUrl("https://nowhere.example.test/", resolve),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
    await expect(
      assertSafeUrl("https://empty.example.test/", async () => []),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
  });

  it("never echoes the URL's query string in the error", async () => {
    try {
      await assertSafeUrl(
        "http://auth.example.test/?code=secret-code",
        resolve,
      );
      throw new Error("expected rejection");
    } catch (err) {
      expect(String((err as Error).message)).not.toContain("secret-code");
    }
  });
});

describe("safeFetch", () => {
  const resolve = resolverFor({
    "a.example.test": [PUBLIC_V4],
    "b.example.test": [PUBLIC_V4],
    "evil.example.test": ["192.168.0.10"],
  });

  function deps(fetchImpl: typeof fetch): SafeFetchDeps {
    return { fetch: fetchImpl, resolve };
  }

  it("fetches with manual redirect handling", async () => {
    const calls: Call[] = [];
    const res = await safeFetch(
      "https://a.example.test/x",
      { method: "GET" },
      deps(fakeFetch([() => Response.json({ ok: true })], calls)),
    );
    expect(res.status).toBe(200);
    expect(calls[0]?.init?.redirect).toBe("manual");
  });

  it("follows a redirect to a safe host", async () => {
    const calls: Call[] = [];
    const res = await safeFetch(
      "https://a.example.test/x",
      {},
      deps(
        fakeFetch(
          [redirect("https://b.example.test/y"), () => Response.json({})],
          calls,
        ),
      ),
    );
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.url)).toEqual([
      "https://a.example.test/x",
      "https://b.example.test/y",
    ]);
  });

  it("resolves relative redirect locations", async () => {
    const calls: Call[] = [];
    await safeFetch(
      "https://a.example.test/x/y",
      {},
      deps(fakeFetch([redirect("../z"), () => Response.json({})], calls)),
    );
    expect(calls[1]?.url).toBe("https://a.example.test/z");
  });

  it("re-checks each redirect hop and blocks a private target", async () => {
    const calls: Call[] = [];
    await expect(
      safeFetch(
        "https://a.example.test/x",
        {},
        deps(fakeFetch([redirect("https://evil.example.test/")], calls)),
      ),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
    expect(calls).toHaveLength(1);
  });

  it("blocks a redirect to the metadata IP and to http", async () => {
    for (const loc of [
      "https://169.254.169.254/latest/meta-data/",
      "http://b.example.test/",
      "https://[::ffff:a9fe:a9fe]/",
    ]) {
      await expect(
        safeFetch(
          "https://a.example.test/",
          {},
          deps(fakeFetch([redirect(loc)])),
        ),
      ).rejects.toBeInstanceOf(McpOAuthSsrfError);
    }
  });

  it("enforces the redirect hop cap", async () => {
    const loop = Array.from({ length: 10 }, () =>
      redirect("https://a.example.test/again"),
    );
    await expect(
      safeFetch(
        "https://a.example.test/",
        {},
        { ...deps(fakeFetch(loop)), maxRedirects: 3 },
      ),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
  });

  it("switches POST to GET without a body on 303 and keeps it on 307", async () => {
    const calls: Call[] = [];
    await safeFetch(
      "https://a.example.test/",
      { method: "POST", body: "a=1" },
      deps(
        fakeFetch(
          [
            redirect("https://b.example.test/1", 303),
            redirect("https://b.example.test/2", 307),
            () => Response.json({}),
          ],
          calls,
        ),
      ),
    );
    expect(calls[1]?.init?.method).toBe("GET");
    expect(calls[1]?.init?.body).toBeUndefined();
    expect(calls[2]?.init?.method).toBe("GET");
  });

  it("drops the Authorization header on a cross-origin redirect", async () => {
    const calls: Call[] = [];
    await safeFetch(
      "https://a.example.test/",
      { method: "GET", headers: { authorization: "Basic xyz" } },
      deps(
        fakeFetch(
          [redirect("https://b.example.test/t", 307), () => Response.json({})],
          calls,
        ),
      ),
    );
    const h = new Headers(calls[1]?.init?.headers);
    expect(h.get("authorization")).toBeNull();
    expect(calls[1]?.init?.method).toBe("GET");
  });

  it("keeps method, body and Authorization on a same-origin 307", async () => {
    const calls: Call[] = [];
    await safeFetch(
      "https://a.example.test/",
      { method: "POST", body: "a=1", headers: { authorization: "Basic xyz" } },
      deps(
        fakeFetch(
          [redirect("https://a.example.test/t", 307), () => Response.json({})],
          calls,
        ),
      ),
    );
    expect(calls[1]?.init?.method).toBe("POST");
    expect(calls[1]?.init?.body).toBe("a=1");
    expect(new Headers(calls[1]?.init?.headers).get("authorization")).toBe(
      "Basic xyz",
    );
  });

  it("refuses to forward a body to another origin on 307/308", async () => {
    for (const status of [307, 308]) {
      const calls: Call[] = [];
      await expect(
        safeFetch(
          "https://a.example.test/",
          { method: "POST", body: "client_secret=s3cret" },
          deps(
            fakeFetch(
              [
                redirect("https://b.example.test/t", status),
                () => Response.json({}),
              ],
              calls,
            ),
          ),
        ),
      ).rejects.toBeInstanceOf(McpOAuthSsrfError);
      expect(calls.map((c) => c.url)).toEqual(["https://a.example.test/"]);
    }
  });

  it("refuses every redirect when maxRedirects is 0", async () => {
    const calls: Call[] = [];
    await expect(
      safeFetch(
        "https://a.example.test/",
        {},
        {
          ...deps(
            fakeFetch(
              [redirect("https://a.example.test/y"), () => Response.json({})],
              calls,
            ),
          ),
          maxRedirects: 0,
        },
      ),
    ).rejects.toThrow("redirects are not allowed");
    expect(calls).toHaveLength(1);
  });

  it("rejects a redirect without a Location header", async () => {
    await expect(
      safeFetch(
        "https://a.example.test/",
        {},
        deps(fakeFetch([() => new Response(null, { status: 302 })])),
      ),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
  });

  it("refuses the initial URL before any fetch when it is unsafe", async () => {
    const calls: Call[] = [];
    await expect(
      safeFetch("https://evil.example.test/", {}, deps(fakeFetch([], calls))),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
    expect(calls).toHaveLength(0);
  });
});
