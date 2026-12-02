-- AlterTable: every existing row takes the default, so existing tokens are runtime.
-- TEXT + CHECK rather than a native enum: consumers' additive-migration guards
-- accept only CREATE TABLE/INDEX and ADD COLUMN, not CREATE TYPE.
ALTER TABLE "AgentToken" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'runtime' CONSTRAINT "AgentToken_kind_check" CHECK ("kind" IN ('runtime', 'tools'));
