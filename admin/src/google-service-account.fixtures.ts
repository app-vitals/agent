/**
 * Test doubles for the keyless Google token source: a clock that can move, and
 * the metadata server and IAM Credentials endpoints as one injected fetch. All
 * names and token values are made up.
 */

import type { Clock } from "./clock.ts";
import {
  GOOGLE_METADATA_TOKEN_URL,
  GoogleServiceAccountTokenService,
} from "./google-service-account-tokens.ts";

export const GOOGLE_READER: string =
  "metrics-reader@example-project.iam.gserviceaccount.com";
export const GOOGLE_UNLISTED: string =
  "someone-else@example-project.iam.gserviceaccount.com";
export const GOOGLE_PLATFORM_TOKEN: string = "made-up-platform-token";

export interface MovableClock extends Clock {
  advance(ms: number): void;
}

export function movableClock(start: string): MovableClock {
  let at = new Date(start).getTime();
  return {
    now: () => new Date(at),
    advance: (ms) => {
      at += ms;
    },
  };
}

export interface GoogleTokenCall {
  url: string;
  init: RequestInit;
}

export interface FakeGoogleTokenEndpoints {
  fetch: typeof fetch;
  calls: GoogleTokenCall[];
  /** The tokens issued so far, in order: `made-up-google-token-1`, ... */
  issued: string[];
  /** Answers the next IAM calls instead of issuing a token; null resets. */
  respondWith(answer: (() => Response) | null): void;
}

/** Issues one-hour tokens on `clock`. */
export function fakeGoogleTokenEndpoints(
  clock: Clock,
): FakeGoogleTokenEndpoints {
  const calls: GoogleTokenCall[] = [];
  const issued: string[] = [];
  let override: (() => Response) | null = null;
  return {
    calls,
    issued,
    respondWith: (answer) => {
      override = answer;
    },
    fetch: (async (url: unknown, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      if (String(url) === GOOGLE_METADATA_TOKEN_URL) {
        return Response.json({
          access_token: GOOGLE_PLATFORM_TOKEN,
          expires_in: 3599,
          token_type: "Bearer",
        });
      }
      if (override) return override();
      const accessToken = `made-up-google-token-${issued.length + 1}`;
      issued.push(accessToken);
      return Response.json({
        accessToken,
        expireTime: new Date(clock.now().getTime() + 3_600_000).toISOString(),
      });
    }) as unknown as typeof fetch,
  };
}

/** The real token service over the fake endpoints. */
export function fakeGoogleTokenService(
  clock: Clock,
  endpoints: FakeGoogleTokenEndpoints,
  allowlist: readonly string[] = [GOOGLE_READER],
): GoogleServiceAccountTokenService {
  return new GoogleServiceAccountTokenService({
    allowlist,
    fetchFn: endpoints.fetch,
    clock,
    logError: () => {},
  });
}
