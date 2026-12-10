-- Additive: two defaulted NOT NULL columns on AgentPhaseMethodology.
-- `rowSource` is "template" | "custom" (validated at the service layer, not
-- here); existing rows read back as custom and enabled. Nothing reads these
-- columns yet.

-- AlterTable
ALTER TABLE "AgentPhaseMethodology" ADD COLUMN "rowSource" TEXT NOT NULL DEFAULT 'custom',
ADD COLUMN "enabled" BOOLEAN NOT NULL DEFAULT true;
