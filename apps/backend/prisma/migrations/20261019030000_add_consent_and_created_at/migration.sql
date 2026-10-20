-- Additive only: three new columns and one index. Nothing is dropped or deleted.

-- Consent record. NULL for interviews created before consent existed; those can
-- never start a new session (session creation requires a recorded consent).
ALTER TABLE "Interview" ADD COLUMN IF NOT EXISTS "consentedAt" TIMESTAMP(3);
ALTER TABLE "Interview" ADD COLUMN IF NOT EXISTS "consentVersion" TEXT;

-- Creation time, used by the 30-day retention purge. Timestamps in this schema are
-- UTC (that is what Prisma writes), so the fallback below is computed in UTC rather
-- than relying on the migrating session's time zone.
ALTER TABLE "Interview" ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3);

-- Fallback for every existing interview: the migration time (never older than reality,
-- so nothing can be purged early because of this migration)...
UPDATE "Interview" SET "createdAt" = timezone('UTC', now()) WHERE "createdAt" IS NULL;

-- ...then interviews that have messages are backfilled with their earliest message
-- time (a real lower bound on when the interview existed). Only ever moves a value
-- earlier, so re-running this is harmless.
UPDATE "Interview" AS i
SET "createdAt" = m.first_message_at
FROM (
    SELECT "interviewId", MIN("createdAt") AS first_message_at
    FROM "Message"
    GROUP BY "interviewId"
) AS m
WHERE m."interviewId" = i."id"
  AND m.first_message_at < i."createdAt";

ALTER TABLE "Interview" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Interview" ALTER COLUMN "createdAt" SET NOT NULL;

CREATE INDEX IF NOT EXISTS "Interview_createdAt_idx" ON "Interview"("createdAt");
