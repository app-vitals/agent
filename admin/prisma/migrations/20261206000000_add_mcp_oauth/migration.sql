-- MCP-OAUTH-1.1: OAuth for MCP servers. Additive only: one column with a
-- default, two new tables with their indexes and FKs. Every existing
-- AgentMcpServer row takes authType 'header' (its static credential map,
-- possibly empty), which is exactly how the proxy authenticates today.
-- TEXT + CHECK rather than native enums: consumers' additive-migration guards
-- accept only CREATE TABLE/INDEX and ADD COLUMN, not CREATE TYPE.
-- AlterTable
ALTER TABLE "AgentMcpServer" ADD COLUMN "authType" TEXT NOT NULL DEFAULT 'header' CONSTRAINT "AgentMcpServer_authType_check" CHECK ("authType" IN ('none', 'header', 'oauth'));

-- CreateTable
CREATE TABLE "McpOAuthConnection" (
    "id" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "registration" TEXT NOT NULL DEFAULT 'manual',
    "clientId" TEXT NOT NULL,
    "clientSecretEncrypted" TEXT,
    "tokenEndpoint" TEXT,
    "tokenEndpointAuthMethods" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "resource" TEXT,
    "accessTokenEncrypted" TEXT,
    "refreshTokenEncrypted" TEXT,
    "expiresAt" TIMESTAMP(3),
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" TEXT NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "McpOAuthConnection_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "McpOAuthConnection_registration_check" CHECK ("registration" IN ('manual', 'cimd', 'dcr')),
    CONSTRAINT "McpOAuthConnection_status_check" CHECK ("status" IN ('pending', 'connected', 'reconnect_needed'))
);

-- CreateTable
CREATE TABLE "McpOAuthRequest" (
    "id" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "stateHash" TEXT NOT NULL,
    "codeVerifierEncrypted" TEXT NOT NULL,
    "expectedIssuer" TEXT NOT NULL,
    "issRequired" BOOLEAN NOT NULL DEFAULT false,
    "redirectUri" TEXT NOT NULL,
    "createdBy" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpOAuthRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "McpOAuthConnection_serverId_key" ON "McpOAuthConnection"("serverId");

-- CreateIndex
CREATE UNIQUE INDEX "McpOAuthRequest_stateHash_key" ON "McpOAuthRequest"("stateHash");

-- CreateIndex
CREATE INDEX "McpOAuthRequest_serverId_idx" ON "McpOAuthRequest"("serverId");

-- CreateIndex
CREATE INDEX "McpOAuthRequest_expiresAt_idx" ON "McpOAuthRequest"("expiresAt");

-- AddForeignKey
ALTER TABLE "McpOAuthConnection" ADD CONSTRAINT "McpOAuthConnection_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "AgentMcpServer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthRequest" ADD CONSTRAINT "McpOAuthRequest_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "AgentMcpServer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
