import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  AUDIT_USER_AGENT_MAX,
  type AuditContextEnv,
  auditContextMiddleware,
  deriveClientIp,
  getAuditContext,
  parseTrustedHops,
  resolveAuditActor,
  resolveRequestId,
} from "./audit-context.ts";

describe("deriveClientIp", () => {
  const peer = "10.0.0.9";
  it("uses the peer with no header", () => {
    expect(deriveClientIp({ peer, forwardedFor: null, trustedHops: 1 })).toBe(
      peer,
    );
  });
  it("ignores a spoofed header without trusted hops", () => {
    expect(
      deriveClientIp({ peer, forwardedFor: "6.6.6.6", trustedHops: null }),
    ).toBe(peer);
  });
  it("single hop", () => {
    expect(
      deriveClientIp({ peer, forwardedFor: "1.2.3.4", trustedHops: 1 }),
    ).toBe("1.2.3.4");
  });
  it("multi hop picks Nth from the right", () => {
    const f = "6.6.6.6, 1.1.1.1, 2.2.2.2, 3.3.3.3";
    expect(deriveClientIp({ peer, forwardedFor: f, trustedHops: 1 })).toBe(
      "3.3.3.3",
    );
    expect(deriveClientIp({ peer, forwardedFor: f, trustedHops: 3 })).toBe(
      "1.1.1.1",
    );
  });
  it("falls back to peer when N exceeds the chain", () => {
    expect(
      deriveClientIp({
        peer,
        forwardedFor: "1.1.1.1, 2.2.2.2",
        trustedHops: 3,
      }),
    ).toBe(peer);
  });
  it("falls back to peer for malformed entries", () => {
    expect(
      deriveClientIp({
        peer,
        forwardedFor: "1.1.1.1, <script>",
        trustedHops: 1,
      }),
    ).toBe(peer);
    expect(deriveClientIp({ peer, forwardedFor: ", ,", trustedHops: 1 })).toBe(
      peer,
    );
  });
  it("handles ipv6 and unknown peer", () => {
    expect(
      deriveClientIp({
        peer: null,
        forwardedFor: "2001:db8::1",
        trustedHops: 1,
      }),
    ).toBe("2001:db8::1");
    expect(
      deriveClientIp({ peer: null, forwardedFor: null, trustedHops: null }),
    ).toBe("unknown");
  });
});

describe("parseTrustedHops", () => {
  it("accepts only positive integers", () => {
    expect(parseTrustedHops("2")).toBe(2);
    for (const v of [undefined, "", "0", "-1", "1.5", "abc", "2x"])
      expect(parseTrustedHops(v)).toBeNull();
  });
});

describe("resolveRequestId", () => {
  it("keeps well-formed ids", () => {
    expect(resolveRequestId("req-1234_abcd.5")).toBe("req-1234_abcd.5");
  });
  it("replaces malformed, short and overlong ids", () => {
    for (const bad of [
      "",
      "short",
      "has space in it",
      "x".repeat(65),
      "a\nb12345678",
    ]) {
      const id = resolveRequestId(bad);
      expect(id).not.toBe(bad);
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
    }
    expect(resolveRequestId(null)).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("resolveAuditActor", () => {
  it("maps each caller kind", () => {
    expect(
      resolveAuditActor({
        caller: { name: "ops", scope: "*" },
        scope: { kind: "admin" },
      }).kind,
    ).toBe("admin");
    expect(
      resolveAuditActor({
        caller: { name: "a", scope: "platform.read" },
        scope: { kind: "platform-read" },
      }).kind,
    ).toBe("platform-read");
    expect(
      resolveAuditActor({
        caller: { name: "a", scope: "platform.ops" },
        scope: { kind: "platform-ops" },
      }).kind,
    ).toBe("platform-ops");
    // The chat key has no actor kind of its own (the audit-events response
    // enum is a closed contract): it records as system with scope chat.
    expect(
      resolveAuditActor({
        caller: { name: "mcp", scope: "chat" },
        scope: { kind: "chat" },
      }),
    ).toEqual({ kind: "system", name: "mcp", email: null, scope: "chat" });
    expect(
      resolveAuditActor({
        caller: { name: "ag1", scope: "ag1" },
        scope: { kind: "agent" },
      }),
    ).toEqual({ kind: "agent", name: "ag1", email: null, scope: "ag1" });
  });
  it("records email only for sessions", () => {
    expect(
      resolveAuditActor({
        caller: { name: "u@x.test", scope: "session" },
        callerEmail: "u@x.test",
      }),
    ).toEqual({
      kind: "session",
      name: "u@x.test",
      email: "u@x.test",
      scope: "session",
    });
  });
  it("is anonymous without auth", () => {
    expect(resolveAuditActor({}).kind).toBe("system");
  });
  it("console session (userEmail only) is a session actor", () => {
    expect(resolveAuditActor({ userEmail: "u@x.test", isAdmin: true })).toEqual(
      {
        kind: "session",
        name: "u@x.test",
        email: "u@x.test",
        scope: "session",
      },
    );
  });
});

describe("auditContextMiddleware", () => {
  function app(env: Record<string, string | undefined> = {}) {
    const a = new Hono<AuditContextEnv>();
    a.use("*", auditContextMiddleware({ env }));
    a.get("/x", (c) => c.json(getAuditContext(c)));
    return a;
  }

  it("populates the context and echoes the request id", async () => {
    const res = await app().request("/x", {
      headers: {
        "x-request-id": "req-abcdef12",
        "x-forwarded-for": "6.6.6.6",
        "user-agent": "ua".repeat(AUDIT_USER_AGENT_MAX),
      },
    });
    const body = await res.json();
    expect(res.headers.get("x-request-id")).toBe("req-abcdef12");
    expect(body.requestId).toBe("req-abcdef12");
    expect(body.ip).toBe("unknown");
    expect(body.forwardedFor).toBe("6.6.6.6");
    expect(body.userAgent.length).toBe(AUDIT_USER_AGENT_MAX);
    expect(body.actor.kind).toBe("system");
  });

  it("echoes the id on a raw Response without rebuilding it", async () => {
    const a = new Hono<AuditContextEnv>();
    a.use("*", auditContextMiddleware({ env: {} }));
    a.get("/raw", () => new Response("Forbidden", { status: 403 }));
    const res = await a.request("/raw", {
      headers: { "x-request-id": "req-abcdef12" },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("x-request-id")).toBe("req-abcdef12");
    expect(await res.text()).toBe("Forbidden");
  });

  it("replaces a bad request id on the response", async () => {
    const res = await app().request("/x", {
      headers: { "x-request-id": "bad id" },
    });
    expect(res.headers.get("x-request-id")).not.toBe("bad id");
  });

  it("uses trusted hops only when configured", async () => {
    const h = { "x-forwarded-for": "6.6.6.6, 1.2.3.4" };
    const off = await (await app().request("/x", { headers: h })).json();
    expect(off.ip).toBe("unknown");
    const on = await (
      await app({ SHIPWRIGHT_ADMIN_TRUSTED_PROXY_HOPS: "1" }).request("/x", {
        headers: h,
      })
    ).json();
    expect(on.ip).toBe("1.2.3.4");
  });

  it("reads the socket peer through @hono/bun's getConnInfo", async () => {
    const server = {
      requestIP: () => ({ address: "9.9.9.9", family: "IPv4", port: 1234 }),
    };
    const res = await app().request("/x", {}, { server });
    expect((await res.json()).ip).toBe("9.9.9.9");
  });

  it("reads the actor from auth variables per caller kind", async () => {
    const a = new Hono<AuditContextEnv>();
    a.use("*", auditContextMiddleware({ env: {} }));
    a.use("*", async (c, next) => {
      // biome-ignore lint/suspicious/noExplicitAny: test-only auth stub
      const cc = c as any;
      cc.set("caller", { name: "k", scope: "*" });
      cc.set("scope", { kind: "admin" });
      await next();
    });
    a.get("/x", (c) => c.json(getAuditContext(c)));
    const body = await (await a.request("/x")).json();
    expect(body.actor).toEqual({
      kind: "admin",
      name: "k",
      email: null,
      scope: "*",
    });
  });
});
