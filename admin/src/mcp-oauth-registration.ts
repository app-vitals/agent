/**
 * admin/src/mcp-oauth-registration.ts
 * How the admin app gets an OAuth client for an MCP server's authorization
 * server. One strategy interface covers the three mechanisms; selection takes
 * the first applicable strategy in the order given (manual if configured,
 * then Client ID Metadata Documents, then Dynamic Client Registration).
 *
 * The manual strategy lives here (CIMD in mcp-oauth-cimd.ts, DCR in
 * mcp-oauth-dcr.ts): the operator registers the callback
 * URL in the provider console and supplies the client ID (and optional
 * secret). No per-provider code. Errors never include the client ID or secret.
 */

import {
  type AuthorizationServerMetadata,
  McpOAuthError,
} from "./mcp-oauth-flow.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

export type McpOAuthRegistrationKind = "manual" | "cimd" | "dcr";

export interface McpOAuthRegistrationContext {
  metadata: AuthorizationServerMetadata;
  redirectUri: string;
  scopes: string[];
}

/** A registered client. `clientSecret` is null for a public client. Never log. */
export interface McpOAuthClientRegistration {
  kind: McpOAuthRegistrationKind;
  clientId: string;
  clientSecret: string | null;
}

export interface McpOAuthRegistrationStrategy {
  readonly kind: McpOAuthRegistrationKind;
  isApplicable(ctx: McpOAuthRegistrationContext): boolean;
  register(
    ctx: McpOAuthRegistrationContext,
  ): Promise<McpOAuthClientRegistration>;
}

export interface ManualClientConfig {
  clientId: string | null | undefined;
  clientSecret?: string | null;
}

// ─── Manual ───────────────────────────────────────────────────────────────────

const MAX_CLIENT_ID = 255;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Operator-supplied client ID and optional secret. */
export function manualClientStrategy(
  config: ManualClientConfig,
): McpOAuthRegistrationStrategy {
  const clientId = config.clientId?.trim() ?? "";
  const secret = config.clientSecret?.trim() ? config.clientSecret : null;
  return {
    kind: "manual",
    isApplicable: () => clientId.length > 0,
    register: async () => {
      if (!clientId) {
        throw new McpOAuthError("invalid_client", "client ID is required");
      }
      if (clientId.length > MAX_CLIENT_ID || CONTROL_RE.test(clientId)) {
        throw new McpOAuthError(
          "invalid_client",
          `client ID must be at most ${MAX_CLIENT_ID} printable characters`,
        );
      }
      return { kind: "manual", clientId, clientSecret: secret };
    },
  };
}

// ─── Selection ────────────────────────────────────────────────────────────────

/** First applicable strategy, in order; no_registration when none applies. */
export function selectRegistrationStrategy(
  strategies: readonly McpOAuthRegistrationStrategy[],
  ctx: McpOAuthRegistrationContext,
): McpOAuthRegistrationStrategy {
  const hit = strategies.find((s) => s.isApplicable(ctx));
  if (!hit) {
    throw new McpOAuthError(
      "no_registration",
      "this server supports neither client ID metadata documents nor dynamic client registration; enter a client ID (and secret) in the Advanced client ID fields",
    );
  }
  return hit;
}
