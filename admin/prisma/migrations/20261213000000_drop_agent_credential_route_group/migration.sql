-- CREDENTIAL-HIDING-11.2: drop the per-agent platform credential-route group
-- switch. Nothing reads it since 11.1 (platform groups are always on).
-- DropTable
DROP TABLE "AgentCredentialRouteGroup";
