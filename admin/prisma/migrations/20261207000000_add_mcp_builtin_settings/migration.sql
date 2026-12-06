-- SLACK-PROXY-1.2: built-in MCP entries (transport 'builtin'). Additive only: two nullable columns.
-- transport stays a plain TEXT column, so no constraint change is needed.
-- AlterTable
ALTER TABLE "AgentMcpServer" ADD COLUMN "builtin" TEXT,
ADD COLUMN "settings" JSONB;
