-- multi-github-apps 1.1: AgentGitHubApp, one row per GitHub App an agent uses.
-- Additive only: new table, indexes and its FK. Existing GH_APP_* AgentEnv rows
-- are copied in by an idempotent backfill at admin boot
-- (backfillAgentGitHubAppsFromEnv), not here: consumers' additive-migration
-- guards reject INSERT in migration SQL.
-- CreateTable
CREATE TABLE "AgentGitHubApp" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "slug" TEXT,
    "clientId" TEXT,
    "privateKeyEncrypted" TEXT NOT NULL,
    "clientSecretEncrypted" TEXT,
    "installationId" TEXT,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentGitHubApp_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentGitHubApp_agentId_idx" ON "AgentGitHubApp"("agentId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentGitHubApp_agentId_appId_key" ON "AgentGitHubApp"("agentId", "appId");

-- AddForeignKey
ALTER TABLE "AgentGitHubApp" ADD CONSTRAINT "AgentGitHubApp_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

