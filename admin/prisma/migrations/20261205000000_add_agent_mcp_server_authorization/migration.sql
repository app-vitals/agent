-- MCP-1.3: who authorized each MCP server and the identity it connects as. Additive only: two nullable columns.
-- AlterTable
ALTER TABLE "AgentMcpServer" ADD COLUMN "authorizedBy" TEXT,
ADD COLUMN "identityLabel" TEXT;
