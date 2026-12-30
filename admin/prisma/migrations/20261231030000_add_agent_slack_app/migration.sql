-- The agent's own Slack app: ids, plus write-only encrypted client and signing
-- secrets. New table only; admin moves old env rows into it at startup.
CREATE TABLE "AgentSlackApp" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "appId" TEXT,
    "clientId" TEXT,
    "clientSecretEncrypted" TEXT,
    "signingSecretEncrypted" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentSlackApp_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AgentSlackApp_agentId_key" ON "AgentSlackApp"("agentId");

ALTER TABLE "AgentSlackApp" ADD CONSTRAINT "AgentSlackApp_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
