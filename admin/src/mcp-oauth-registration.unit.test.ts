/**
 * admin/src/mcp-oauth-registration.unit.test.ts
 * Client registration strategies: the manual client ID strategy and the
 * first-applicable selection order.
 */

import { describe, expect, it } from "bun:test";
import type { AuthorizationServerMetadata } from "./mcp-oauth-flow.ts";
import { McpOAuthError } from "./mcp-oauth-flow.ts";
import {
  type McpOAuthRegistrationContext,
  type McpOAuthRegistrationStrategy,
  manualClientStrategy,
  selectRegistrationStrategy,
} from "./mcp-oauth-registration.ts";

const META: AuthorizationServerMetadata = {
  issuer: "https://auth.example.test",
  authorization_endpoint: "https://auth.example.test/authorize",
  token_endpoint: "https://auth.example.test/token",
};

const ctx: McpOAuthRegistrationContext = {
  metadata: META,
  redirectUri: "https://admin.example.test/oauth/callback",
  scopes: [],
};

describe("manualClientStrategy", () => {
  it("is applicable when a client ID is configured and returns it", async () => {
    const s = manualClientStrategy({
      clientId: "  client-1 ",
      clientSecret: "sec",
    });
    expect(s.kind).toBe("manual");
    expect(s.isApplicable(ctx)).toBe(true);
    expect(await s.register(ctx)).toEqual({
      kind: "manual",
      clientId: "client-1",
      clientSecret: "sec",
    });
  });

  it("treats an empty secret as a public client", async () => {
    const s = manualClientStrategy({
      clientId: "client-1",
      clientSecret: "  ",
    });
    expect((await s.register(ctx)).clientSecret).toBeNull();
    const t = manualClientStrategy({ clientId: "client-1" });
    expect((await t.register(ctx)).clientSecret).toBeNull();
  });

  it("is not applicable without a client ID", () => {
    expect(manualClientStrategy({ clientId: "" }).isApplicable(ctx)).toBe(
      false,
    );
    expect(manualClientStrategy({ clientId: null }).isApplicable(ctx)).toBe(
      false,
    );
  });

  it("rejects a client ID with control characters or too long, without echoing it", async () => {
    for (const clientId of ["bad\nid", "x".repeat(300)]) {
      const s = manualClientStrategy({
        clientId,
        clientSecret: "secret-value",
      });
      try {
        await s.register(ctx);
        throw new Error("expected failure");
      } catch (err) {
        expect(err).toBeInstanceOf(McpOAuthError);
        expect((err as McpOAuthError).code).toBe("invalid_client");
        expect((err as Error).message).not.toContain("secret-value");
        expect((err as Error).message).not.toContain("bad\nid");
      }
    }
  });

  it("refuses to register when not applicable", async () => {
    await expect(
      manualClientStrategy({ clientId: "" }).register(ctx),
    ).rejects.toBeInstanceOf(McpOAuthError);
  });
});

describe("selectRegistrationStrategy", () => {
  const never: McpOAuthRegistrationStrategy = {
    kind: "dcr",
    isApplicable: () => false,
    register: async () => {
      throw new Error("unreachable");
    },
  };
  const always: McpOAuthRegistrationStrategy = {
    kind: "cimd",
    isApplicable: () => true,
    register: async () => ({
      kind: "cimd",
      clientId: "https://c",
      clientSecret: null,
    }),
  };

  it("picks the first applicable strategy in order", () => {
    const manual = manualClientStrategy({ clientId: "m" });
    expect(selectRegistrationStrategy([manual, always], ctx)).toBe(manual);
    expect(
      selectRegistrationStrategy(
        [manualClientStrategy({ clientId: "" }), never, always],
        ctx,
      ),
    ).toBe(always);
  });

  it("fails with no_registration when nothing applies", () => {
    expect(() => selectRegistrationStrategy([never], ctx)).toThrow(
      expect.objectContaining({ code: "no_registration" }),
    );
  });
});
