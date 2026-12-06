-- MCP-OAUTH: a dynamically registered client is bound to the redirect URI it
-- was registered with; remembering it lets the admin re-register when the
-- callback URL changes instead of failing every sign-in with a redirect
-- mismatch. Additive only: one nullable column.
-- AlterTable
ALTER TABLE "McpOAuthConnection" ADD COLUMN "redirectUri" TEXT;
