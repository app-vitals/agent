-- AENV-2.1: service allowlist. Additive only: one new table and one nullable
-- Agent.services column.

-- AlterTable
ALTER TABLE "Agent" ADD COLUMN "services" JSONB;

-- CreateTable
CREATE TABLE "AccountAllowedService" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "registryId" TEXT NOT NULL,
    "repository" TEXT NOT NULL,
    "tag" TEXT NOT NULL,
    "digest" TEXT NOT NULL,
    "scanStatus" TEXT NOT NULL DEFAULT 'not_scanned',
    "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountAllowedService_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AccountAllowedService_accountId_idx" ON "AccountAllowedService"("accountId");

-- CreateIndex
CREATE UNIQUE INDEX "AccountAllowedService_accountId_repository_digest_key" ON "AccountAllowedService"("accountId", "repository", "digest");

-- AddForeignKey
ALTER TABLE "AccountAllowedService" ADD CONSTRAINT "AccountAllowedService_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountAllowedService" ADD CONSTRAINT "AccountAllowedService_registryId_fkey" FOREIGN KEY ("registryId") REFERENCES "AccountRegistry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
