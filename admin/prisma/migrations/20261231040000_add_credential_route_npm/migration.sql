-- npm credential routes: the scopes served by the private registry (`upstream`)
-- and the registry for everything else. Additive; other kinds leave them unset.
ALTER TABLE "AgentCredentialRoute" ADD COLUMN "publicUpstream" TEXT,
ADD COLUMN "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[];
