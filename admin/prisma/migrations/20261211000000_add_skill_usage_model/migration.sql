-- AddColumn: model to AgentCronRunSkillUsage (additive, nullable, no backfill).
-- The model an Agent/Task dispatch requested via its `model` input; existing
-- rows and skill/root rows stay NULL.
ALTER TABLE "AgentCronRunSkillUsage" ADD COLUMN     "model" TEXT;
