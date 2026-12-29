-- How the agent signs in to its model, and the account secret chosen for it.
-- Both nullable: an agent with no method is delivered what it was before.
ALTER TABLE "Agent" ADD COLUMN "modelSignIn" TEXT;
ALTER TABLE "Agent" ADD COLUMN "modelSignInSecret" TEXT;
