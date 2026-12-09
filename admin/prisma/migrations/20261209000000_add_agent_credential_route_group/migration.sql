-- CREDENTIAL-HIDING-10.1: per-agent platform credential-route group switch.
-- Additive only: one new table. No row = group off (the default).
-- CreateTable
CREATE TABLE "AgentCredentialRouteGroup" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentCredentialRouteGroup_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentCredentialRouteGroup_agentId_name_key" ON "AgentCredentialRouteGroup"("agentId", "name");

-- AddForeignKey
ALTER TABLE "AgentCredentialRouteGroup" ADD CONSTRAINT "AgentCredentialRouteGroup_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

