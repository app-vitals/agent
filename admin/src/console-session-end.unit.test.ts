/**
 * admin/src/console-session-end.unit.test.ts
 * Every sign-in path puts a fresh session id in the console cookie, and
 * sign-out without an ended-session store still clears the cookie.
 */

import { describe, expect, it } from "bun:test";
import { verify } from "hono/jwt";
import {
  makeGoogleClient,
  makeMockDeps,
  makeOktaClient,
  makeSessionCookie,
  SESSION_SECRET,
  TEST_OIDC_NONCE,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";

async function devSid(): Promise<unknown> {
  const app = createAdminUIApp(
    makeMockDeps({
      devAuthEnabled: true,
      googleClient: makeGoogleClient(),
    }),
  );
  const res = await app.request("/admin/dev-login");
  const value = /admin_session=([^;]+)/.exec(
    res.headers.get("set-cookie") ?? "",
  )?.[1] as string;
  return (await verify(value, SESSION_SECRET, "HS256")).sid;
}

async function callbackSid(path: string): Promise<unknown> {
  const app = createAdminUIApp(
    makeMockDeps({
      googleClient: makeGoogleClient(),
      oktaClient: makeOktaClient(),
    }),
  );
  const oauthState = encodeURIComponent(
    JSON.stringify({
      nonce: "state-1",
      codeVerifier: "test-code-verifier",
      oidcNonce: TEST_OIDC_NONCE,
    }),
  );
  const res = await app.request(
    `https://example.com${path}?state=state-1&code=c`,
    { headers: { cookie: `oauth_state=${oauthState}` } },
  );
  const value = /admin_session=([^;,]+)/.exec(
    res.headers.get("set-cookie") ?? "",
  )?.[1] as string;
  return (await verify(value, SESSION_SECRET, "HS256")).sid;
}

describe("console session ids", () => {
  it("Google sign-in issues a different sid each time", async () => {
    const first = await callbackSid("/admin/auth/callback");
    const second = await callbackSid("/admin/auth/callback");
    expect(typeof first).toBe("string");
    expect(typeof second).toBe("string");
    expect(first).not.toBe(second);
  });

  it("Okta sign-in issues a different sid each time", async () => {
    const first = await callbackSid("/admin/auth/okta/callback");
    const second = await callbackSid("/admin/auth/okta/callback");
    expect(typeof first).toBe("string");
    expect(typeof second).toBe("string");
    expect(first).not.toBe(second);
  });

  it("dev-login issues a different sid each time", async () => {
    const first = await devSid();
    const second = await devSid();
    expect(typeof first).toBe("string");
    expect(first).not.toBe(second);
  });

  it("sign-out without a store clears the cookie and redirects", async () => {
    const res = await createAdminUIApp(makeMockDeps()).request(
      "/admin/logout",
      {
        method: "POST",
        headers: { cookie: `admin_session=${await makeSessionCookie()}` },
      },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("set-cookie")).toContain("admin_session=;");
  });
});
