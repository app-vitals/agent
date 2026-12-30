-- CreateTable: AgentConditionsSnapshot — one row per agent, holding the
-- agent's most recently reported conditions. agentId is unique so
-- PUT /agents/:id/conditions can upsert a single row. Additive only.

-- CreateTable
CREATE TABLE "AgentConditionsSnapshot" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "reportedAt" TIMESTAMP(3) NOT NULL,
    "conditions" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentConditionsSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentConditionsSnapshot_agentId_key" ON "AgentConditionsSnapshot"("agentId");

-- AddForeignKey
ALTER TABLE "AgentConditionsSnapshot" ADD CONSTRAINT "AgentConditionsSnapshot_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
