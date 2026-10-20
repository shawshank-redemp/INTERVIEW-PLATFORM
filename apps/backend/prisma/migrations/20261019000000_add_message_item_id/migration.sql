-- AlterTable
ALTER TABLE "Message" ADD COLUMN IF NOT EXISTS "itemId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Message_itemId_key" ON "Message"("itemId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Message_interviewId_createdAt_idx" ON "Message"("interviewId", "createdAt");
