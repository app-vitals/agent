-- Env var names an http credential route asks the runtime to set. Null: none.
ALTER TABLE "AgentCredentialRoute" ADD COLUMN "urlEnvVar" TEXT;
ALTER TABLE "AgentCredentialRoute" ADD COLUMN "tokenEnvVar" TEXT;
