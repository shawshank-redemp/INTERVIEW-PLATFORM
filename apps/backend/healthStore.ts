import { prisma } from "./db";
import { DatabaseCheckError } from "./health";

// Read-only. Selects zero rows, so it needs no data and touches none, but it fails if
// the database is missing any column or enum value this build depends on, which is
// exactly what a forgotten `prisma migrate deploy` looks like.
export async function checkDatabase(): Promise<void> {
    try {
        await prisma.$queryRaw`SELECT 1`;
    } catch {
        throw new DatabaseCheckError("unreachable");
    }
    try {
        await prisma.$queryRaw`
            SELECT "consentedAt", "consentVersion", "createdAt", "sessionCount", "lastSessionAt",
                   "evaluationStartedAt", "evaluationAttempts",
                   'Evaluating'::"InterviewStatus" AS evaluating, 'Failed'::"InterviewStatus" AS failed
            FROM "Interview" LIMIT 0`;
        await prisma.$queryRaw`SELECT "itemId", "createdAt" FROM "Message" LIMIT 0`;
    } catch {
        throw new DatabaseCheckError("schema_outdated");
    }
}
