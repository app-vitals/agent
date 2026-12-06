-- MCP-OAUTH: a sign-in request carries the client and endpoints it was started
-- with (AES-256-GCM encrypted JSON), so start() no longer overwrites the
-- server's live connection; the callback writes it only after the token
-- exchange succeeds. Additive only: one nullable column.
-- AlterTable
ALTER TABLE "McpOAuthRequest" ADD COLUMN "connectionEncrypted" TEXT;
