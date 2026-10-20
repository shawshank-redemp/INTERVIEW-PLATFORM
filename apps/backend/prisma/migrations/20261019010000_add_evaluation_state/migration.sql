-- AlterEnum
ALTER TYPE "InterviewStatus" ADD VALUE IF NOT EXISTS 'Evaluating';
ALTER TYPE "InterviewStatus" ADD VALUE IF NOT EXISTS 'Failed';

-- AlterTable
ALTER TABLE "Interview" ADD COLUMN IF NOT EXISTS "evaluationStartedAt" TIMESTAMP(3);
ALTER TABLE "Interview" ADD COLUMN IF NOT EXISTS "evaluationAttempts" INTEGER NOT NULL DEFAULT 0;
