-- AENV-1.1: account registries and images. Additive only: two new tables and
-- one nullable Agent.imageId column with a foreign key.

-- AlterTable
ALTER TABLE "Agent" ADD COLUMN "imageId" TEXT;

-- CreateTable
CREATE TABLE "AccountRegistry" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "repositoryPrefix" TEXT,
    "credentialEncrypted" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountRegistry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccountImage" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "registryId" TEXT NOT NULL,
    "repository" TEXT NOT NULL,
    "tag" TEXT NOT NULL,
    "digest" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "scanStatus" TEXT NOT NULL DEFAULT 'not_scanned',
    "platformBaseVersion" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountImage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AccountRegistry_accountId_name_key" ON "AccountRegistry"("accountId", "name");

-- CreateIndex
CREATE INDEX "AccountImage_accountId_idx" ON "AccountImage"("accountId");

-- CreateIndex
CREATE UNIQUE INDEX "AccountImage_registryId_repository_tag_key" ON "AccountImage"("registryId", "repository", "tag");

-- AddForeignKey
ALTER TABLE "Agent" ADD CONSTRAINT "Agent_imageId_fkey" FOREIGN KEY ("imageId") REFERENCES "AccountImage"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountRegistry" ADD CONSTRAINT "AccountRegistry_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountImage" ADD CONSTRAINT "AccountImage_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountImage" ADD CONSTRAINT "AccountImage_registryId_fkey" FOREIGN KEY ("registryId") REFERENCES "AccountRegistry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
