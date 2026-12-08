-- CREDENTIAL-HIDING-1.1: per-agent credential routes. Additive only: one new table.
-- CreateTable
CREATE TABLE "AgentCredentialRoute" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "upstream" TEXT NOT NULL,
    "sourceKind" TEXT NOT NULL,
    "sourceRef" TEXT,
    "literalEncrypted" TEXT,
    "policy" JSONB NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentCredentialRoute_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentCredentialRoute_agentId_idx" ON "AgentCredentialRoute"("agentId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentCredentialRoute_agentId_name_key" ON "AgentCredentialRoute"("agentId", "name");

-- AddForeignKey
ALTER TABLE "AgentCredentialRoute" ADD CONSTRAINT "AgentCredentialRoute_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
