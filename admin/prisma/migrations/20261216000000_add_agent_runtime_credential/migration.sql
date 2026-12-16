-- Runtime-only per-agent credentials (Slack bot/app tokens first). Additive only: one new table.
-- CreateTable
CREATE TABLE "AgentRuntimeCredential" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "valueEncrypted" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentRuntimeCredential_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentRuntimeCredential_agentId_idx" ON "AgentRuntimeCredential"("agentId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentRuntimeCredential_agentId_name_key" ON "AgentRuntimeCredential"("agentId", "name");

-- AddForeignKey
ALTER TABLE "AgentRuntimeCredential" ADD CONSTRAINT "AgentRuntimeCredential_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
