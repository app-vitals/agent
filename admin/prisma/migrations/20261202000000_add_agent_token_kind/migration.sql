-- CreateEnum
CREATE TYPE "AgentTokenKind" AS ENUM ('runtime', 'tools');

-- AlterTable: every existing row takes the default, so existing tokens are runtime.
ALTER TABLE "AgentToken" ADD COLUMN "kind" "AgentTokenKind" NOT NULL DEFAULT 'runtime';
