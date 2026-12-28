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

import {
  McpOAuthError,
  selectTokenEndpointAuthMethod,
} from "./mcp-oauth-flow.ts";
import type {
  McpOAuthClientRegistration,
  McpOAuthRegistrationContext,
  McpOAuthRegistrationStrategy,
} from "./mcp-oauth-registration.ts";
import { type SafeFetchDeps, safeFetch } from "./mcp-oauth-ssrf.ts";
import type { McpOAuthStore } from "./mcp-oauth-store.ts";

export const DCR_CLIENT_NAME: string = "Shipwright Admin";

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
 * reused only when it was itself created by DCR for the same issuer and the
 * same redirect URI, so a manual or CIMD connection is never mistaken for a
 * registered client, and a changed callback URL triggers a fresh registration
 * instead of a redirect mismatch at the authorization endpoint.
 *
 * put() runs while a sign-in is only starting, and saving a connection clears
 * its tokens, so it leaves a connection that holds tokens alone: the new client
 * is saved with the rest of the connection when that sign-in succeeds.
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
        view.issuer !== ctx.metadata.issuer ||
        view.redirectUri !== ctx.redirectUri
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
      const live = await store.getConnection(serverId);
      if (live?.hasAccessToken || live?.hasRefreshToken) return;
      await store.saveConnection(serverId, {
        issuer: ctx.metadata.issuer,
        registration: "dcr",
        clientId: registration.clientId,
        clientSecret: registration.clientSecret,
        tokenEndpoint: ctx.metadata.token_endpoint,
        redirectUri: ctx.redirectUri,
        tokenEndpointAuthMethods:
          ctx.metadata.token_endpoint_auth_methods_supported ?? [],
        scopes: ctx.scopes,
      });
    },
  };
}

/**
 * Prefer a public client; else the secret method the token request will use
 * (selectTokenEndpointAuthMethod: client_secret_basic, then
 * client_secret_post), so the client is registered for exactly the method it
 * later authenticates with. An absent list means client_secret_basic
 * (RFC 8414).
 */
export function dcrAuthMethod(
  supported: string[] | undefined,
): "none" | "client_secret_post" | "client_secret_basic" {
  if (supported?.includes("none")) return "none";
  const method = selectTokenEndpointAuthMethod(supported, true);
  return method === "client_secret_post"
    ? "client_secret_post"
    : "client_secret_basic";
}

function fail(message: string): never {
  throw new McpOAuthError("invalid_client", message);
}

/**
 * Reads at most MAX_RESPONSE_BYTES of the body: a larger Content-Length is
 * refused before reading, and the stream is cancelled once the byte cap is
 * passed, so an oversized response is never buffered whole.
 */
async function readCappedText(res: Response): Promise<string> {
  const tooLarge = (): never =>
    fail("client registration response is too large");
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    tooLarge();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function readJson(res: Response): Promise<unknown> {
  let text: string;
  try {
    text = await readCappedText(res);
  } catch (e) {
    if (e instanceof McpOAuthError) throw e;
    return fail("client registration response could not be read");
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
