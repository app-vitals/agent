-- Per-person send rate limit: the admin chat API counts one author's recent
-- user messages (GET /threads/author-sends). Additive, non-unique index.
-- CreateIndex
CREATE INDEX "Message_authorEmail_createdAt_idx" ON "Message"("authorEmail", "createdAt");
