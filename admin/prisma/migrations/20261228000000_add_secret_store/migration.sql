-- Secret store (agent-secrets-and-connections 1.1): write-only secrets owned
-- by an account or by one agent, and attachments of account secrets to agents
-- or templates. Additive only: three new tables. Values are encrypted at the
-- service layer (admin/src/secret-store.ts) and never returned by a read.
-- Names are upper-case env-var names so a case variant cannot sit beside an
-- existing name; delivery is 'broker' or 'exposed'; an attachment names
-- exactly one of an agent or a template.

-- CreateTable
CREATE TABLE "AccountSecret" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "valueEncrypted" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountSecret_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AccountSecret_name_check" CHECK ("name" ~ '^[A-Z_][A-Z0-9_]{0,127}$')
);

-- CreateTable
CREATE TABLE "AgentSecret" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "valueEncrypted" TEXT NOT NULL,
    "delivery" TEXT NOT NULL DEFAULT 'broker',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentSecret_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AgentSecret_name_check" CHECK ("name" ~ '^[A-Z_][A-Z0-9_]{0,127}$'),
    CONSTRAINT "AgentSecret_delivery_check" CHECK ("delivery" IN ('broker', 'exposed'))
);

-- CreateTable
CREATE TABLE "AccountSecretAttachment" (
    "id" TEXT NOT NULL,
    "secretId" TEXT NOT NULL,
    "agentId" TEXT,
    "templateId" TEXT,
    "delivery" TEXT NOT NULL DEFAULT 'broker',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountSecretAttachment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AccountSecretAttachment_delivery_check" CHECK ("delivery" IN ('broker', 'exposed')),
    CONSTRAINT "AccountSecretAttachment_one_target_check" CHECK (("agentId" IS NULL) <> ("templateId" IS NULL))
);

-- CreateIndex
CREATE UNIQUE INDEX "AccountSecret_accountId_name_key" ON "AccountSecret"("accountId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "AgentSecret_agentId_name_key" ON "AgentSecret"("agentId", "name");

-- CreateIndex
CREATE INDEX "AccountSecretAttachment_agentId_idx" ON "AccountSecretAttachment"("agentId");

-- CreateIndex
CREATE INDEX "AccountSecretAttachment_templateId_idx" ON "AccountSecretAttachment"("templateId");

-- CreateIndex
CREATE UNIQUE INDEX "AccountSecretAttachment_secretId_agentId_key" ON "AccountSecretAttachment"("secretId", "agentId");

-- CreateIndex
CREATE UNIQUE INDEX "AccountSecretAttachment_secretId_templateId_key" ON "AccountSecretAttachment"("secretId", "templateId");

-- AddForeignKey
ALTER TABLE "AccountSecret" ADD CONSTRAINT "AccountSecret_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentSecret" ADD CONSTRAINT "AgentSecret_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountSecretAttachment" ADD CONSTRAINT "AccountSecretAttachment_secretId_fkey" FOREIGN KEY ("secretId") REFERENCES "AccountSecret"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountSecretAttachment" ADD CONSTRAINT "AccountSecretAttachment_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountSecretAttachment" ADD CONSTRAINT "AccountSecretAttachment_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "AgentTemplate"("id") ON DELETE CASCADE ON UPDATE CASCADE;
