-- Console sessions that were signed out. A new table only.
CREATE TABLE "EndedConsoleSession" (
    "sid" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EndedConsoleSession_pkey" PRIMARY KEY ("sid")
);

CREATE INDEX "EndedConsoleSession_expiresAt_idx" ON "EndedConsoleSession"("expiresAt");
