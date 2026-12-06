/**
 * admin/src/mcp-oauth-dcr.ts
 * Dynamic Client Registration (RFC 7591), the last-resort registration
 * strategy: when neither a manual client nor CIMD applies and the
 * authorization server advertises a registration_endpoint, register a client
 * once and reuse it for later sign-ins.
 *
 * The returned client secret is held only in memory and in the encrypted
 * connection row (McpOAuthStore). Errors never include the response body, the
 * client ID or the secret.
 */

import { McpOAuthError } from "./mcp-oauth-flow.ts";
import type {
  McpOAuthClientRegistration,
  McpOAuthRegistrationContext,
  McpOAuthRegistrationStrategy,
} from "./mcp-oauth-registration.ts";
import { type SafeFetchDeps, safeFetch } from "./mcp-oauth-ssrf.ts";
import type { McpOAuthStore } from "./mcp-oauth-store.ts";

export const DCR_CLIENT_NAME = "Shipwright Admin";

const MAX_CLIENT_ID = 255;
const MAX_RESPONSE_BYTES = 64 * 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Where a registered client is remembered between sign-ins. */
export interface DcrClientCache {
  /** The previously registered client for this authorization server, if any. */
  get(
    ctx: McpOAuthRegistrationContext,
  ): Promise<McpOAuthClientRegistration | null>;
  /** Persist a newly registered client (secret encrypted by the store). */
  put(
    ctx: McpOAuthRegistrationContext,
    registration: McpOAuthClientRegistration,
  ): Promise<void>;
}

/**
 * Cache backed by the server's encrypted McpOAuthConnection row. A row is
 * reused only when it was itself created by DCR for the same issuer, so a
 * manual or CIMD connection is never mistaken for a registered client.
 */
export function storeDcrClientCache(
  store: McpOAuthStore,
  serverId: string,
): DcrClientCache {
  return {
    async get(ctx) {
      const view = await store.getConnection(serverId);
      if (
        !view ||
        view.registration !== "dcr" ||
        view.issuer !== ctx.metadata.issuer
      ) {
        return null;
      }
      const secrets = await store.getConnectionSecrets(serverId);
      if (!secrets) return null;
      return {
        kind: "dcr",
        clientId: secrets.clientId,
        clientSecret: secrets.clientSecret,
      };
    },
    async put(ctx, registration) {
      await store.saveConnection(serverId, {
        issuer: ctx.metadata.issuer,
        registration: "dcr",
        clientId: registration.clientId,
        clientSecret: registration.clientSecret,
        tokenEndpoint: ctx.metadata.token_endpoint,
        tokenEndpointAuthMethods:
          ctx.metadata.token_endpoint_auth_methods_supported ?? [],
        scopes: ctx.scopes,
      });
    },
  };
}

/** Prefer a public client; else the first secret method the server lists. */
export function dcrAuthMethod(
  supported: readonly string[] | undefined,
): "none" | "client_secret_post" | "client_secret_basic" {
  // RFC 8414: an absent list means client_secret_basic.
  if (!supported) return "client_secret_basic";
  if (supported.includes("none")) return "none";
  if (supported.includes("client_secret_post")) return "client_secret_post";
  return "client_secret_basic";
}

function fail(message: string): never {
  throw new McpOAuthError("invalid_client", message);
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.length > MAX_RESPONSE_BYTES) {
    fail("client registration response is too large");
  }
  try {
    return JSON.parse(text);
  } catch {
    return fail("client registration response is not valid JSON");
  }
}

/** Dynamic Client Registration against `registration_endpoint`. */
export function dcrClientStrategy(
  deps: SafeFetchDeps & { cache: DcrClientCache },
): McpOAuthRegistrationStrategy {
  return {
    kind: "dcr",
    isApplicable: (ctx) => Boolean(ctx.metadata.registration_endpoint),
    register: async (ctx): Promise<McpOAuthClientRegistration> => {
      const cached = await deps.cache.get(ctx);
      if (cached) return cached;

      const endpoint = ctx.metadata.registration_endpoint;
      if (!endpoint) fail("the server has no registration endpoint");
      const method = dcrAuthMethod(
        ctx.metadata.token_endpoint_auth_methods_supported,
      );
      const request: Record<string, unknown> = {
        client_name: DCR_CLIENT_NAME,
        redirect_uris: [ctx.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: method,
      };
      if (ctx.scopes.length > 0) request.scope = ctx.scopes.join(" ");

      let res: Response;
      try {
        res = await safeFetch(
          endpoint,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify(request),
          },
          { ...deps, maxRedirects: 0 },
        );
      } catch {
        return fail("client registration request failed");
      }
      if (res.status !== 200 && res.status !== 201) {
        return fail(`client registration was rejected (HTTP ${res.status})`);
      }

      const body = await readJson(res);
      const rec =
        body && typeof body === "object"
          ? (body as Record<string, unknown>)
          : {};
      const clientId = rec.client_id;
      if (
        typeof clientId !== "string" ||
        clientId.length === 0 ||
        clientId.length > MAX_CLIENT_ID ||
        CONTROL_RE.test(clientId)
      ) {
        return fail("client registration response has no usable client_id");
      }
      const secret = rec.client_secret;
      if (secret !== undefined && typeof secret !== "string") {
        return fail(
          "client registration response has an invalid client_secret",
        );
      }

      const registration: McpOAuthClientRegistration = {
        kind: "dcr",
        clientId,
        clientSecret: secret ? secret : null,
      };
      await deps.cache.put(ctx, registration);
      return registration;
    },
  };
}
