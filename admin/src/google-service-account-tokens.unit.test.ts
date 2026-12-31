/**
 * The keyless Google token source: allowlist parsing, the two-step mint
 * (metadata server, then generateAccessToken), caching, refresh before expiry
 * and errors that never carry a token. Injected fetch and clock, no network.
 */

import { describe, expect, it } from "bun:test";
import {
  fakeGoogleTokenEndpoints,
  GOOGLE_PLATFORM_TOKEN,
  GOOGLE_READER,
  GOOGLE_UNLISTED,
  movableClock,
} from "./google-service-account.fixtures.ts";
import {
  GOOGLE_METADATA_TOKEN_URL,
  GoogleServiceAccountTokenError,
  GoogleServiceAccountTokenService,
  isGoogleApisUpstream,
  isGoogleServiceAccountEmail,
  parseGoogleServiceAccountAllowlist,
} from "./google-service-account-tokens.ts";

const MINUTE = 60_000;

function setup(allowlist: readonly string[] = [GOOGLE_READER]) {
  const clock = movableClock("2026-01-01T00:00:00Z");
  const google = fakeGoogleTokenEndpoints(clock);
  const logs: string[] = [];
  const service = new GoogleServiceAccountTokenService({
    allowlist,
    fetchFn: google.fetch,
    clock,
    logError: (m) => logs.push(m),
  });
  const mints = () =>
    google.calls.filter((c) => c.url !== GOOGLE_METADATA_TOKEN_URL);
  return { clock, google, logs, service, mints };
}

async function failure(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(GoogleServiceAccountTokenError);
    return err as Error;
  }
  throw new Error("expected a rejection");
}

describe("isGoogleServiceAccountEmail", () => {
  it("accepts a user-managed service account only", () => {
    expect(isGoogleServiceAccountEmail(GOOGLE_READER)).toBe(true);
    for (const bad of [
      "",
      "someone@example.com",
      "123456-compute@developer.gserviceaccount.com",
      "metrics-reader@example-project.iam.gserviceaccount.com.evil.test",
      "Metrics-Reader@example-project.iam.gserviceaccount.com",
      "metrics-reader@example-project.iam.gserviceaccount.com\n",
      " metrics-reader@example-project.iam.gserviceaccount.com",
      "../x@example-project.iam.gserviceaccount.com",
      "a/b-reader@example-project.iam.gserviceaccount.com",
      "metrics-reader@a/b-project.iam.gserviceaccount.com",
      "short@example-project.iam.gserviceaccount.com",
    ]) {
      expect(isGoogleServiceAccountEmail(bad)).toBe(false);
    }
  });
});

describe("isGoogleApisUpstream", () => {
  it("accepts https googleapis.com hosts only", () => {
    for (const ok of [
      "https://logging.googleapis.com",
      "https://monitoring.googleapis.com/v3",
      "https://www.googleapis.com/",
    ]) {
      expect(isGoogleApisUpstream(ok)).toBe(true);
    }
    for (const bad of [
      "http://logging.googleapis.com",
      "https://logging.googleapis.com:8443",
      "https://logging.googleapis.com.evil.test",
      "https://evilgoogleapis.com",
      "https://googleapis.com.",
      "https://user@logging.googleapis.com",
      "https://example.com/logging.googleapis.com",
      "not a url",
    ]) {
      expect(isGoogleApisUpstream(bad)).toBe(false);
    }
  });
});

describe("parseGoogleServiceAccountAllowlist", () => {
  it("is empty when unset or blank", () => {
    expect(parseGoogleServiceAccountAllowlist(undefined)).toEqual([]);
    expect(parseGoogleServiceAccountAllowlist(" , ")).toEqual([]);
  });

  it("splits, trims and de-duplicates", () => {
    expect(
      parseGoogleServiceAccountAllowlist(
        `${GOOGLE_READER}, ${GOOGLE_UNLISTED},${GOOGLE_READER}`,
      ),
    ).toEqual([GOOGLE_READER, GOOGLE_UNLISTED]);
  });

  it("throws on an entry that is not a service account, wildcards included", () => {
    for (const bad of ["*", "someone@example.com"]) {
      expect(() => parseGoogleServiceAccountAllowlist(bad)).toThrow(
        "SHIPWRIGHT_GOOGLE_SERVICE_ACCOUNT_ALLOWLIST",
      );
    }
  });
});

describe("GoogleServiceAccountTokenService", () => {
  it("mints with the platform identity, read-only scopes and no redirects", async () => {
    const { service, google } = setup();
    expect(await service.getAccessToken(GOOGLE_READER)).toBe(
      "made-up-google-token-1",
    );
    const [metadata, mint] = google.calls;
    expect(google.calls).toHaveLength(2);
    expect(metadata?.url).toBe(GOOGLE_METADATA_TOKEN_URL);
    expect(new Headers(metadata?.init.headers).get("metadata-flavor")).toBe(
      "Google",
    );
    expect(mint?.url).toBe(
      `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${GOOGLE_READER}:generateAccessToken`,
    );
    expect(mint?.init.method).toBe("POST");
    expect(new Headers(mint?.init.headers).get("authorization")).toBe(
      `Bearer ${GOOGLE_PLATFORM_TOKEN}`,
    );
    const body = JSON.parse(String(mint?.init.body)) as unknown;
    expect(body).toEqual({
      scope: [
        "https://www.googleapis.com/auth/logging.read",
        "https://www.googleapis.com/auth/monitoring.read",
      ],
      lifetime: "3600s",
    });
    for (const call of google.calls) {
      expect(call.init.redirect).toBe("manual");
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("reuses a fresh token and refreshes it ten minutes before expiry", async () => {
    const { service, clock, mints } = setup();
    await service.getAccessToken(GOOGLE_READER);
    clock.advance(49 * MINUTE);
    expect(await service.getAccessToken(GOOGLE_READER)).toBe(
      "made-up-google-token-1",
    );
    expect(mints()).toHaveLength(1);
    clock.advance(MINUTE);
    expect(await service.getAccessToken(GOOGLE_READER)).toBe(
      "made-up-google-token-2",
    );
    expect(mints()).toHaveLength(2);
  });

  it("shares one mint between concurrent callers", async () => {
    const { service, mints } = setup();
    const tokens = await Promise.all([
      service.getAccessToken(GOOGLE_READER),
      service.getAccessToken(GOOGLE_READER),
    ]);
    expect(new Set(tokens).size).toBe(1);
    expect(mints()).toHaveLength(1);
  });

  it("keeps the last good token while a refresh fails, until it expires", async () => {
    const { service, clock, google, logs } = setup();
    await service.getAccessToken(GOOGLE_READER);
    google.respondWith(() => new Response("nope", { status: 503 }));
    clock.advance(55 * MINUTE);
    expect(await service.getAccessToken(GOOGLE_READER)).toBe(
      "made-up-google-token-1",
    );
    expect(logs).toHaveLength(1);
    clock.advance(5 * MINUTE);
    await failure(service.getAccessToken(GOOGLE_READER));
    google.respondWith(null);
    clock.advance(MINUTE);
    expect(await service.getAccessToken(GOOGLE_READER)).toBe(
      "made-up-google-token-2",
    );
  });

  it("does not call Google again right after a failure", async () => {
    const { service, clock, google, mints } = setup();
    google.respondWith(() => new Response("", { status: 403 }));
    await failure(service.getAccessToken(GOOGLE_READER));
    await failure(service.getAccessToken(GOOGLE_READER));
    expect(mints()).toHaveLength(1);
    clock.advance(30_000);
    await failure(service.getAccessToken(GOOGLE_READER));
    expect(mints()).toHaveLength(2);
  });

  it("refuses an account outside the allowlist without calling Google", async () => {
    for (const allowlist of [[], [GOOGLE_READER]]) {
      const { service, google } = setup(allowlist);
      expect(service.isAllowed(GOOGLE_UNLISTED)).toBe(false);
      await failure(service.getAccessToken(GOOGLE_UNLISTED));
      expect(google.calls).toEqual([]);
    }
    expect(setup([]).service.enabled).toBe(false);
    expect(setup().service.enabled).toBe(true);
  });

  it("puts no token or response body in errors and logs", async () => {
    const leaky = "made-up-leaky-token";
    for (const answer of [
      () => new Response(`denied ${leaky}`, { status: 403 }),
      () =>
        new Response(null, {
          status: 302,
          headers: { location: `https://evil.test/${leaky}` },
        }),
      () => new Response(`not json ${leaky}`),
      () => Response.json({ accessToken: leaky, expireTime: "never" }),
      () =>
        Response.json({
          accessToken: leaky,
          expireTime: "2025-01-01T00:00:00Z",
        }),
      () =>
        Response.json({
          accessToken: `${leaky}\r\nx: y`,
          expireTime: "2026-01-01T01:00:00Z",
        }),
      () => {
        throw new Error(`socket ${leaky} ${GOOGLE_PLATFORM_TOKEN}`);
      },
    ]) {
      const { service, google, logs } = setup();
      google.respondWith(answer);
      const err = await failure(service.getAccessToken(GOOGLE_READER));
      const text = `${err.message} ${err.stack} ${String(err.cause)} ${logs.join("\n")}`;
      expect(logs).toHaveLength(1);
      expect(text).not.toContain(leaky);
      expect(text).not.toContain(GOOGLE_PLATFORM_TOKEN);
    }
  });
});
