-- CFGUX-10.5: AgentCredentialRoute provenance for template reconcile.
-- Additive only: one defaulted NOT NULL column; every existing row reads back
-- as 'custom'. `source` is "template" | "custom" (validated at the service layer).

-- AlterTable
ALTER TABLE "AgentCredentialRoute" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'custom';
