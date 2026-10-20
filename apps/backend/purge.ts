// Usage (from apps/backend):
//   bun run purge              dry run: only counts what would be deleted
//   bun run purge --execute    actually deletes interviews older than RETENTION_DAYS
// Safe to run repeatedly. Nothing runs this automatically: schedule it yourself.
import { prisma } from "./db";
import { prismaPurgeStore } from "./retentionStore";
import { purgeExpired, RETENTION_DAYS } from "./retention";

const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== "--execute");
if (unknown.length) {
    console.error(`[purge] unknown argument(s): ${unknown.join(" ")}. Only --execute is supported.`);
    process.exit(2);
}
if (!process.env.DATABASE_URL) {
    console.error("[purge] DATABASE_URL is not set");
    process.exit(2);
}

// Identify the target without printing credentials, so an operator can confirm it.
try {
    const u = new URL(process.env.DATABASE_URL);
    console.log(`[purge] database: ${u.hostname}:${u.port || "5432"}${u.pathname} (retention ${RETENTION_DAYS} days)`);
} catch {
    console.log("[purge] database: (unparseable DATABASE_URL)");
}

try {
    await purgeExpired({ store: prismaPurgeStore, execute: args.includes("--execute") });
} catch (err) {
    // Name only: Prisma messages can embed query data.
    console.error(`[purge] failed: ${err instanceof Error ? err.name : "unknown error"}`);
    process.exitCode = 1;
} finally {
    await prisma.$disconnect();
}
