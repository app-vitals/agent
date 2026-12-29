-- The gateway address the account secret was chosen for. Nullable: with none,
-- a chosen account secret is not delivered to a gateway.
ALTER TABLE "Agent" ADD COLUMN "modelSignInApprovedUrl" TEXT;
