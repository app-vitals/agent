-- References from credential routes and MCP server headers to stored secrets.
-- Additive: nullable columns only, no existing row changes.
ALTER TABLE "AgentCredentialRoute" ADD COLUMN "secretApproval" TEXT;

ALTER TABLE "AgentMcpServer" ADD COLUMN "secretHeaders" JSONB,
ADD COLUMN "secretApproval" TEXT;
