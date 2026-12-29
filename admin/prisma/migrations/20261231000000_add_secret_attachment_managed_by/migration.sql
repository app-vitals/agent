-- Marks attachments a template item's shared secret reference made, so they go
-- with the item. Additive: one nullable column, existing rows read as
-- hand-made.
ALTER TABLE "AccountSecretAttachment" ADD COLUMN "managedBy" TEXT;
