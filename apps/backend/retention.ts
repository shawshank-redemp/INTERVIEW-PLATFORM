// Interview data (transcript, score, feedback) is deleted this many days after the
// interview was created. The consent notice states this number; a test keeps them equal.
export const RETENTION_DAYS = 30;
export const DAY_MS = 24 * 60 * 60 * 1000;

export const retentionCutoff = (now: Date, days = RETENTION_DAYS) => new Date(now.getTime() - days * DAY_MS);

export interface PurgeStore {
    // Interviews strictly older than the cutoff.
    countExpired(cutoff: Date): Promise<number>;
    // Deletes up to `limit` expired interviews and their messages in ONE transaction
    // (all or nothing). Returns what it deleted; {0,0} when nothing is left.
    deleteExpiredBatch(cutoff: Date, limit: number): Promise<{ interviews: number; messages: number }>;
}

export type PurgeResult = {
    mode: "dry-run" | "execute";
    cutoff: Date;
    expired: number;
    deletedInterviews: number;
    deletedMessages: number;
    remaining: number;
};

// Counts and status only: nothing in here reads or logs transcript content.
export async function purgeExpired({
    store, now = new Date(), execute = false, batchSize = 100, maxBatches = 50, log = console,
}: {
    store: PurgeStore;
    now?: Date;
    execute?: boolean;
    batchSize?: number;
    maxBatches?: number;
    log?: Pick<Console, "log">;
}): Promise<PurgeResult> {
    const cutoff = retentionCutoff(now);
    const expired = await store.countExpired(cutoff);
    const base = { cutoff, expired, deletedInterviews: 0, deletedMessages: 0 };

    if (!execute) {
        log.log(`[purge] dry run: ${expired} interview(s) created before ${cutoff.toISOString()} would be deleted. Re-run with --execute to delete.`);
        return { mode: "dry-run", ...base, remaining: expired };
    }

    let deletedInterviews = 0;
    let deletedMessages = 0;
    // Bounded: at most maxBatches * batchSize interviews per run; run again for more.
    for (let i = 0; i < maxBatches; i++) {
        const batch = await store.deleteExpiredBatch(cutoff, batchSize);
        if (batch.interviews === 0) break;
        deletedInterviews += batch.interviews;
        deletedMessages += batch.messages;
    }
    const remaining = await store.countExpired(cutoff);
    log.log(`[purge] deleted ${deletedInterviews} interview(s) and ${deletedMessages} message(s) created before ${cutoff.toISOString()}; ${remaining} expired interview(s) remain.`);
    return { mode: "execute", ...base, deletedInterviews, deletedMessages, remaining };
}
