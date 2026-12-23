/**
 * admin/src/mcp-oauth-cimd.ts
 * Client ID Metadata Documents (CIMD) registration. Admin serves a client
 * metadata document at a stable public HTTPS URL and uses that URL as the
 * OAuth client_id, when the authorization server advertises
 * client_id_metadata_document_supported.
 *
 * The document describes a public client: no secret, authorization_code and
 * refresh_token grants, the callback as the only redirect URI. When admin is
 * not reachable at a public https URL the strategy is simply not applicable,
 * so selection falls through to the next method instead of failing.
 */

import type { Hono } from "hono";
import { McpOAuthError } from "./mcp-oauth-flow.ts";
import type {
  McpOAuthClientRegistration,
  McpOAuthRegistrationContext,
  McpOAuthRegistrationStrategy,
} from "./mcp-oauth-registration.ts";

/** Stable path of the client metadata document; its URL is the client_id. */
export const CIMD_DOCUMENT_PATH: string = "/oauth/client-metadata.json";

export const CIMD_CLIENT_NAME: string = "Shipwright Admin";

export interface ClientMetadataDocument {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: "none";
}

const PRIVATE_V4 =
  /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

function isNonPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h.includes(":")) return true; // IPv6 literals are never a stable public name
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return true; // IP literals: not a stable name
  if (PRIVATE_V4.test(h)) return true;
  return !h.includes(".");
}

/**
 * The public https origin admin is reachable at, or null when the configured
 * base URL is absent, not https, carries credentials, or is a local or
 * private host. Only the origin is kept.
 */
export function resolvePublicHttpsBase(
  baseUrl: string | null | undefined,
): string | null {
  if (!baseUrl) return null;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (isNonPublicHost(url.hostname)) return null;
  return url.origin;
}

/** The client_id: the document's own public URL. */
export function cimdClientId(publicBase: string): string {
  return `${publicBase}${CIMD_DOCUMENT_PATH}`;
}

/** The document served at `cimdClientId(publicBase)`. No secret of any kind. */
export function buildClientMetadataDocument(
  publicBase: string,
  redirectUri: string,
): ClientMetadataDocument {
  return {
    client_id: cimdClientId(publicBase),
    client_name: CIMD_CLIENT_NAME,
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export interface CimdConfig {
  /** Public origin of the admin app (SHIPWRIGHT_ADMIN_APP_BASE_URL). */
  publicBaseUrl: string | null | undefined;
}

/** CIMD strategy: applicable only with server support and a public https admin. */
export function cimdClientStrategy(
  config: CimdConfig,
): McpOAuthRegistrationStrategy {
  const base = resolvePublicHttpsBase(config.publicBaseUrl);
  return {
    kind: "cimd",
    isApplicable: (ctx: McpOAuthRegistrationContext) =>
      base !== null &&
      ctx.metadata.client_id_metadata_document_supported === true,
    register: async (): Promise<McpOAuthClientRegistration> => {
      if (!base) {
        throw new McpOAuthError(
          "invalid_client",
          "admin is not reachable at a public https URL",
        );
      }
      return { kind: "cimd", clientId: cimdClientId(base), clientSecret: null };
    },
  };
}

/**
 * Mounts the public, unauthenticated GET document route. A no-op when admin
 * has no public https URL, so the route is absent exactly when CIMD is skipped.
 * The authorization server fetches this anonymously, so it must not sit behind
 * admin auth.
 */
export function mountClientMetadataDocument(
  // biome-ignore lint/suspicious/noExplicitAny: the root app carries arbitrary Env generics
  root: Hono<any>,
  opts: CimdConfig & { redirectUri: string },
): void {
  const base = resolvePublicHttpsBase(opts.publicBaseUrl);
  if (!base) return;
  const body = JSON.stringify(
    buildClientMetadataDocument(base, opts.redirectUri),
  );
  root.get(CIMD_DOCUMENT_PATH, (c) =>
    c.body(body, 200, {
      "Content-Type": "application/json; charset=UTF-8",
      "Cache-Control": "public, max-age=3600",
    }),
  );
}
