-- MCP setup UX 2.1: the proxy's per-server backend status report. Additive
-- only: one new table, keyed by (and cascading with) its AgentMcpServer row.

-- CreateTable
CREATE TABLE "AgentMcpServerBackendStatus" (
    "serverId" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "tools" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "reportedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentMcpServerBackendStatus_pkey" PRIMARY KEY ("serverId"),
    CONSTRAINT "AgentMcpServerBackendStatus_state_check" CHECK ("state" IN ('connected', 'zero_tools', 'failed', 'needs_reconnect'))
);

-- AddForeignKey
ALTER TABLE "AgentMcpServerBackendStatus" ADD CONSTRAINT "AgentMcpServerBackendStatus_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "AgentMcpServer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
