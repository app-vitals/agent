-- Admin-only per-agent switch for public repo fetch through the git proxy. Additive only: one nullable column, existing agents keep NULL (off).
-- AlterTable
ALTER TABLE "Agent" ADD COLUMN "publicRepoFetch" BOOLEAN;
