/**
 * admin/src/console-origin-check.unit.test.ts
 * Decision table, mode parsing and middleware behaviour of the console
 * same-origin check.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  type ConsoleOriginInput,
  type ConsoleOriginMode,
  consoleOriginCheck,
  decideConsoleOrigin,
  isRetiredLogMode,
  parseConsoleOriginMode,
  warnRetiredSecurityModes,
} from "./console-origin-check.ts";

const PUBLIC_ORIGIN = "https://console.example.com";

function input(over: Partial<ConsoleOriginInput>): ConsoleOriginInput {
  return {
    method: "POST",
    path: "/admin/agents/a1/crons",
    secFetchSite: null,
    origin: null,
    hasBearer: false,
    publicOrigin: PUBLIC_ORIGIN,
    ...over,
  };
}

interface Row {
  name: string;
  input: ConsoleOriginInput;
  allowed: boolean;
  reason: string;
}

const TABLE: Row[] = [
  {
    name: "same-origin",
    input: input({ secFetchSite: "same-origin" }),
    allowed: true,
    reason: "sec_fetch_same_origin",
  },
  {
    name: "none (user-initiated)",
    input: input({ secFetchSite: "none" }),
    allowed: true,
    reason: "sec_fetch_none",
  },
  {
    name: "same-site without Origin",
    input: input({ secFetchSite: "same-site" }),
    allowed: false,
    reason: "sec_fetch_same_site",
  },
  {
    name: "cross-site without Origin",
    input: input({ secFetchSite: "cross-site" }),
    allowed: false,
    reason: "sec_fetch_cross_site",
  },
  {
    name: "cross-site with matching Origin",
    input: input({ secFetchSite: "cross-site", origin: PUBLIC_ORIGIN }),
    allowed: true,
    reason: "origin_match",
  },
  {
    name: "matching Origin only",
    input: input({ origin: PUBLIC_ORIGIN }),
    allowed: true,
    reason: "origin_match",
  },
  {
    name: "non-matching Origin only",
    input: input({ origin: "https://evil.example.net" }),
    allowed: false,
    reason: "origin_mismatch",
  },
  {
    name: "cross-site with non-matching Origin",
    input: input({
      secFetchSite: "cross-site",
      origin: "https://evil.example.net",
    }),
    allowed: false,
    reason: "sec_fetch_cross_site",
  },
  {
    name: "Origin null",
    input: input({ origin: "null" }),
    allowed: false,
    reason: "origin_mismatch",
  },
  {
    name: "neither header",
    input: input({}),
    allowed: false,
    reason: "missing_headers",
  },
  {
    name: "bearer request with no headers",
    input: input({ hasBearer: true }),
    allowed: true,
    reason: "bearer",
  },
  {
    name: "bearer request, cross-site",
    input: input({ hasBearer: true, secFetchSite: "cross-site" }),
    allowed: true,
    reason: "bearer",
  },
  {
    name: "OAuth callback, cross-site",
    input: input({
      method: "POST",
      path: "/admin/auth/callback",
      secFetchSite: "cross-site",
    }),
    allowed: true,
    reason: "oauth_callback",
  },
  {
    name: "OIDC callback, no headers",
    input: input({ path: "/admin/auth/okta/callback" }),
    allowed: true,
    reason: "oauth_callback",
  },
  {
    name: "safe method, cross-site",
    input: input({ method: "GET", secFetchSite: "cross-site" }),
    allowed: true,
    reason: "safe_method",
  },
];

describe("decideConsoleOrigin decision table", () => {
  for (const row of TABLE) {
    it(`${row.name}: ${row.allowed ? "allowed" : "refused"} (${row.reason})`, () => {
      const d = decideConsoleOrigin(row.input);
      expect(d.allowed).toBe(row.allowed);
      expect(d.reason).toBe(row.reason);
    });
  }
});

describe("parseConsoleOriginMode", () => {
  it("defaults to enforce when unset or empty", () => {
    expect(parseConsoleOriginMode(undefined)).toBe("enforce");
    expect(parseConsoleOriginMode("")).toBe("enforce");
  });
  it("accepts off and enforce (case-insensitive, trimmed)", () => {
    expect(parseConsoleOriginMode("off")).toBe("off");
    expect(parseConsoleOriginMode(" Enforce ")).toBe("enforce");
  });
  it("treats a leftover retired `log` value as enforce, without throwing", () => {
    expect(parseConsoleOriginMode("log")).toBe("enforce");
    expect(parseConsoleOriginMode(" LOG ")).toBe("enforce");
    expect(isRetiredLogMode("LOG")).toBe(true);
    expect(isRetiredLogMode("enforce")).toBe(false);
    expect(isRetiredLogMode(undefined)).toBe(false);
  });
  it("throws on an unknown value", () => {
    expect(() => parseConsoleOriginMode("block")).toThrow(/off\|enforce/);
  });
});

describe("warnRetiredSecurityModes", () => {
  function collect(env: Record<string, string | undefined>): string[] {
    const lines: string[] = [];
    warnRetiredSecurityModes(env, (m) => lines.push(m));
    return lines;
  }

  it("warns once per variable left on the retired `log`", () => {
    expect(
      collect({
        SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK: "log",
        SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE: "LOG",
      }),
    ).toEqual([
      "[console-origin-check] SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK=log is retired; enforcing. Use `enforce` or `off`.",
      "[token-policy] SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE is retired; unlisted runtime-token routes are always refused. Remove the variable.",
    ]);
  });

  it("keys each warning to its own variable", () => {
    expect(collect({ SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK: " Log " })).toEqual(
      [
        "[console-origin-check] SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK=log is retired; enforcing. Use `enforce` or `off`.",
      ],
    );
    expect(collect({ SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE: "log" })).toEqual([
      "[token-policy] SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE is retired; unlisted runtime-token routes are always refused. Remove the variable.",
    ]);
  });

  it("stays silent when neither variable is the retired `log`", () => {
    expect(collect({})).toEqual([]);
    expect(
      collect({
        SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK: "enforce",
        SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE: "off",
      }),
    ).toEqual([]);
  });
});

function buildApp(
  mode: ConsoleOriginMode,
  lines: string[],
  appBaseUrl: string | undefined = PUBLIC_ORIGIN,
): Hono {
  const app = new Hono();
  app.use(
    "/admin/*",
    consoleOriginCheck({ mode, appBaseUrl, log: (l) => lines.push(l) }),
  );
  app.post("/admin/agents/:id/crons", (c) => c.text("ok"));
  app.get("/admin/auth/callback", (c) => c.text("cb"));
  return app;
}

async function post(
  app: Hono,
  headers: Record<string, string>,
  path = "/admin/agents/a1/crons",
) {
  return app.request(path, { method: "POST", headers });
}

function headersOf(i: ConsoleOriginInput): Record<string, string> {
  const h: Record<string, string> = {};
  if (i.secFetchSite) h["sec-fetch-site"] = i.secFetchSite;
  if (i.origin) h.origin = i.origin;
  if (i.hasBearer) h.authorization = "Bearer t";
  return h;
}

describe("consoleOriginCheck middleware: enforce mode", () => {
  for (const row of TABLE.filter((r) => r.input.method === "POST")) {
    it(`${row.name}: ${row.allowed ? "passes" : "403"}`, async () => {
      const lines: string[] = [];
      const app = buildApp("enforce", lines);
      const res = await post(app, headersOf(row.input), row.input.path);
      if (row.allowed) {
        expect(res.status).not.toBe(403);
        expect(lines).toHaveLength(0);
      } else {
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "cross_origin_request" });
        expect(JSON.parse(lines[0] as string).outcome).toBe("refused");
      }
    });
  }

  it("never refuses safe methods", async () => {
    const app = buildApp("enforce", []);
    const res = await app.request("/admin/auth/callback", {
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(200);
  });
});

describe("consoleOriginCheck middleware: off mode and origin source", () => {
  it("does nothing in off mode", async () => {
    const lines: string[] = [];
    const res = await post(buildApp("off", lines), {});
    expect(res.status).toBe(200);
    expect(lines).toHaveLength(0);
  });

  it("falls back to the request origin when no app base URL is set", async () => {
    const lines: string[] = [];
    const app = buildApp("enforce", lines, "");
    const ok = await app.request(
      "http://host.example.org/admin/agents/a1/crons",
      {
        method: "POST",
        headers: { origin: "http://host.example.org" },
      },
    );
    expect(ok.status).toBe(200);
    const bad = await app.request(
      "http://host.example.org/admin/agents/a1/crons",
      {
        method: "POST",
        headers: { origin: PUBLIC_ORIGIN },
      },
    );
    expect(bad.status).toBe(403);
  });

  it("truncates an oversized Origin in the log line", async () => {
    const lines: string[] = [];
    await post(buildApp("enforce", lines), {
      origin: `https://${"a".repeat(500)}`,
    });
    expect(JSON.parse(lines[0] as string).origin.length).toBeLessThanOrEqual(
      201,
    );
  });
});
