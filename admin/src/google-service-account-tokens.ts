/**
 * admin/src/google-service-account-tokens.ts
 * Short-lived, read-only Google access tokens for credential routes with a
 * `google-service-account:EMAIL` source. No key is stored: the admin pod's own
 * workload identity (from the metadata server) calls the IAM Credentials API
 * to impersonate the named account.
 *
 * - Only accounts in the operator's allowlist
 *   (SHIPWRIGHT_GOOGLE_SERVICE_ACCOUNT_ALLOWLIST) can be named. It is checked
 *   on every call, before the cache; an empty one disables the source.
 * - The scopes are fixed here and read-only. No caller can choose them.
 * - Tokens are held in memory only and replaced well before they expire: the
 *   broker polls its routes about once a minute, so it always holds a live one.
 *   While a refresh fails the last token is served until it expires.
 * - Neither the platform's token, the minted token nor a response body is ever
 *   put in an error or a log line. Redirects are not followed.
 */

import { z } from "zod";
import { type Clock, SystemClock } from "./clock.ts";
import { UnprocessableEntityError } from "./errors.ts";

export const GOOGLE_SERVICE_ACCOUNT_ALLOWLIST_ENV: string =
  "SHIPWRIGHT_GOOGLE_SERVICE_ACCOUNT_ALLOWLIST";

/** The stored `sourceKind` of a route that names a Google service account. */
export const GOOGLE_SERVICE_ACCOUNT_SOURCE_KIND: string =
  "google-service-account";

export const GOOGLE_METADATA_TOKEN_URL: string =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const IAM_CREDENTIALS_URL =
  "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts";

/** The only scopes ever requested. Reads of Cloud Logging and Monitoring. */
export const GOOGLE_READ_ONLY_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/logging.read",
  "https://www.googleapis.com/auth/monitoring.read",
];

const LIFETIME_MS = 60 * 60_000;
/** Replace a token this long before it expires. */
const REFRESH_BEFORE_MS = 10 * 60_000;
/** Do not ask Google again for an account this soon after a failure. */
const RETRY_AFTER_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;

/**
 * A user-managed service account. The value goes into a URL path, so nothing
 * else is accepted. Google's own default accounts are left out on purpose:
 * they usually hold broad roles.
 */
const SERVICE_ACCOUNT_RE =
  /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;

export function isGoogleServiceAccountEmail(value: string): boolean {
  return SERVICE_ACCOUNT_RE.test(value);
}

/**
 * True for `https://googleapis.com` or a host below it, on the default port.
 * A Google token is sent nowhere else, whoever edits the route.
 */
export function isGoogleApisUpstream(upstream: string): boolean {
  let url: URL;
  try {
    url = new URL(upstream);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    (url.hostname === "googleapis.com" ||
      url.hostname.endsWith(".googleapis.com"))
  );
}

/**
 * The allowlist from its comma-separated env value. Throws on an entry that is
 * not a service account email, so a typo fails the boot, not a later call.
 */
export function parseGoogleServiceAccountAllowlist(
  raw: string | undefined,
): string[] {
  const entries = (raw ?? "")
    .split(",")
    .map((e) => e.trim())
    .filter((e) => e !== "");
  for (const entry of entries) {
    if (!isGoogleServiceAccountEmail(entry)) {
      throw new Error(
        `${GOOGLE_SERVICE_ACCOUNT_ALLOWLIST_ENV}: "${entry}" is not a service account email (NAME@PROJECT.iam.gserviceaccount.com)`,
      );
    }
  }
  return [...new Set(entries)];
}

/** What the route and template services need of the token service. */
export interface GoogleServiceAccountTokens {
  /** False with an empty allowlist: the source is off. */
  readonly enabled: boolean;
  isAllowed(email: string): boolean;
  /** Rejects with GoogleServiceAccountTokenError when there is no token. */
  getAccessToken(email: string): Promise<string>;
}

/**
 * 422 when `email` may not be named. Absent `tokens` (no source wired) refuses
 * every account.
 */
export function assertGoogleServiceAccountAllowed(
  tokens: Pick<GoogleServiceAccountTokens, "isAllowed"> | undefined,
  routeName: string,
  email: string,
): void {
  if (tokens?.isAllowed(email)) return;
  throw new UnprocessableEntityError(
    `credential route ${routeName}: the Google service account is not in the operator's allowlist (${GOOGLE_SERVICE_ACCOUNT_ALLOWLIST_ENV})`,
  );
}

/** The step that failed and an HTTP status at most; never a response body. */
export class GoogleServiceAccountTokenError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GoogleServiceAccountTokenError";
  }
}

export interface GoogleServiceAccountTokenServiceOptions {
  allowlist: readonly string[];
  fetchFn?: typeof fetch;
  clock?: Clock;
  logError?: (message: string) => void;
}

const MetadataToken = z.object({ access_token: z.string().min(1) });
const MintedToken = z.object({
  // Goes into an Authorization header: visible ASCII only.
  accessToken: z.string().regex(/^[\x21-\x7e]+$/),
  expireTime: z.string(),
});

interface HeldToken {
  token: string;
  expiresAtMs: number;
}

export class GoogleServiceAccountTokenService
  implements GoogleServiceAccountTokens
{
  private readonly allowlist: ReadonlySet<string>;
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly logError: (message: string) => void;
  private readonly held = new Map<string, HeldToken>();
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly retryAtMs = new Map<string, number>();

  constructor(opts: GoogleServiceAccountTokenServiceOptions) {
    this.allowlist = new Set(opts.allowlist);
    this.fetchFn = opts.fetchFn ?? fetch;
    this.clock = opts.clock ?? SystemClock();
    this.logError = opts.logError ?? ((m) => console.error(m));
  }

  get enabled(): boolean {
    return this.allowlist.size > 0;
  }

  isAllowed(email: string): boolean {
    return isGoogleServiceAccountEmail(email) && this.allowlist.has(email);
  }

  async getAccessToken(email: string): Promise<string> {
    if (!this.isAllowed(email)) {
      throw new GoogleServiceAccountTokenError(
        "the Google service account is not in the allowlist",
      );
    }
    const held = this.held.get(email);
    if (held && this.nowMs() < held.expiresAtMs - REFRESH_BEFORE_MS) {
      return held.token;
    }
    try {
      return await this.refresh(email);
    } catch (err) {
      if (held && this.nowMs() < held.expiresAtMs) return held.token;
      throw err;
    }
  }

  private nowMs(): number {
    return this.clock.now().getTime();
  }

  /** One mint per account at a time, and none right after a failure. */
  private refresh(email: string): Promise<string> {
    const running = this.inflight.get(email);
    if (running) return running;
    if (this.nowMs() < (this.retryAtMs.get(email) ?? 0)) {
      return Promise.reject(
        new GoogleServiceAccountTokenError(
          "the last Google token request failed; waiting before the next one",
        ),
      );
    }
    const pending = this.mint(email)
      .then((minted) => {
        this.held.set(email, minted);
        this.retryAtMs.delete(email);
        return minted.token;
      })
      .catch((err: unknown) => {
        this.retryAtMs.set(email, this.nowMs() + RETRY_AFTER_MS);
        const safe =
          err instanceof GoogleServiceAccountTokenError
            ? err
            : new GoogleServiceAccountTokenError("Google token request failed");
        this.logError(
          `[admin] no Google access token for ${email}: ${safe.message}`,
        );
        throw safe;
      })
      .finally(() => {
        this.inflight.delete(email);
      });
    this.inflight.set(email, pending);
    return pending;
  }

  private async mint(email: string): Promise<HeldToken> {
    const identity = await this.request(
      "workload identity token request",
      GOOGLE_METADATA_TOKEN_URL,
      { headers: { "Metadata-Flavor": "Google" } },
      MetadataToken,
    );
    const askedAtMs = this.nowMs();
    const minted = await this.request(
      "service account token request",
      // Validated by isAllowed(): no character here needs escaping.
      `${IAM_CREDENTIALS_URL}/${email}:generateAccessToken`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${identity.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          scope: GOOGLE_READ_ONLY_SCOPES,
          lifetime: `${LIFETIME_MS / 1000}s`,
        }),
      },
      MintedToken,
    );
    const expiresAtMs = Date.parse(minted.expireTime);
    if (!(expiresAtMs > askedAtMs)) {
      throw new GoogleServiceAccountTokenError(
        "service account token request returned no valid expiry",
      );
    }
    return {
      token: minted.accessToken,
      // Never trust a token for longer than was asked for.
      expiresAtMs: Math.min(expiresAtMs, askedAtMs + LIFETIME_MS),
    };
  }

  private async request<T>(
    step: string,
    url: string,
    init: RequestInit,
    schema: z.ZodType<T>,
  ): Promise<T> {
    let res: Response;
    let body: unknown;
    try {
      res = await this.fetchFn(url, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      body = res.ok ? await res.json().catch(() => undefined) : undefined;
      if (!res.ok) await res.body?.cancel().catch(() => {});
    } catch {
      // The underlying text could echo the request; drop it.
      throw new GoogleServiceAccountTokenError(`${step} failed: network error`);
    }
    if (!res.ok) {
      throw new GoogleServiceAccountTokenError(
        `${step} failed with status ${res.status}`,
        res.status,
      );
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new GoogleServiceAccountTokenError(
        `${step} returned an unexpected response`,
        res.status,
      );
    }
    return parsed.data;
  }
}
