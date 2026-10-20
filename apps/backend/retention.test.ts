import { describe, expect, test } from "bun:test";
import { DAY_MS, purgeExpired, retentionCutoff, RETENTION_DAYS, type PurgeStore } from "./retention";

const NOW = new Date("2026-06-30T12:00:00.000Z");
const cutoff = retentionCutoff(NOW);
const ago = (ms: number) => new Date(NOW.getTime() - ms);

// In-memory store with the same selection rule as retentionStore.ts: createdAt strictly before cutoff.
function fakeStore(rows: { id: string; createdAt: Date; messages: number }[], failOnBatch?: number) {
    let batches = 0;
    const store: PurgeStore = {
        async countExpired(c) { return rows.filter((r) => r.createdAt < c).length; },
        async deleteExpiredBatch(c, limit) {
            if (++batches === failOnBatch) throw new Error("boom");
            const doomed = rows.filter((r) => r.createdAt < c).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).slice(0, limit);
            for (const d of doomed) rows.splice(rows.indexOf(d), 1);
            return { interviews: doomed.length, messages: doomed.reduce((n, d) => n + d.messages, 0) };
        },
    };
    return { store, rows, batches: () => batches };
}
const silent = { log() {} };

describe("retention cutoff", () => {
    test("30 days, exactly", () => {
        expect(RETENTION_DAYS).toBe(30);
        expect(cutoff.getTime()).toBe(NOW.getTime() - 30 * DAY_MS);
    });

    test("boundary: 1s newer than 30 days is kept, exactly 30 days is kept, 1ms older is deleted", async () => {
        const f = fakeStore([
            { id: "newer", createdAt: ago(30 * DAY_MS - 1000), messages: 1 },
            { id: "exact", createdAt: ago(30 * DAY_MS), messages: 1 },
            { id: "older", createdAt: ago(30 * DAY_MS + 1), messages: 1 },
            { id: "ancient", createdAt: ago(400 * DAY_MS), messages: 1 },
            { id: "fresh", createdAt: ago(1000), messages: 1 },
        ]);
        const r = await purgeExpired({ store: f.store, now: NOW, execute: true, log: silent });
        expect(r.deletedInterviews).toBe(2);
        expect(f.rows.map((x) => x.id).sort()).toEqual(["exact", "fresh", "newer"]);
    });
});

describe("purgeExpired", () => {
    const old = () => Array.from({ length: 7 }, (_, i) => ({ id: `o${i}`, createdAt: ago((31 + i) * DAY_MS), messages: 2 }));

    test("dry run (the default) deletes nothing and reports the count", async () => {
        const f = fakeStore(old());
        const lines: string[] = [];
        const r = await purgeExpired({ store: f.store, now: NOW, log: { log: (m: string) => void lines.push(m) } });
        expect(r).toMatchObject({ mode: "dry-run", expired: 7, deletedInterviews: 0, remaining: 7 });
        expect(f.rows.length).toBe(7);
        expect(f.batches()).toBe(0);
        expect(lines.join()).toContain("dry run");
    });

    test("execute deletes interviews and their messages, and is idempotent", async () => {
        const f = fakeStore([...old(), { id: "keep", createdAt: ago(DAY_MS), messages: 5 }]);
        const first = await purgeExpired({ store: f.store, now: NOW, execute: true, batchSize: 3, log: silent });
        expect(first).toMatchObject({ mode: "execute", deletedInterviews: 7, deletedMessages: 14, remaining: 0 });
        const second = await purgeExpired({ store: f.store, now: NOW, execute: true, log: silent });
        expect(second).toMatchObject({ deletedInterviews: 0, deletedMessages: 0, remaining: 0 });
        expect(f.rows.map((r) => r.id)).toEqual(["keep"]);
    });

    test("bounded: at most maxBatches * batchSize per run; the rest is reported and a re-run finishes it", async () => {
        const f = fakeStore(old());
        const first = await purgeExpired({ store: f.store, now: NOW, execute: true, batchSize: 2, maxBatches: 2, log: silent });
        expect(first).toMatchObject({ deletedInterviews: 4, remaining: 3 });
        const second = await purgeExpired({ store: f.store, now: NOW, execute: true, batchSize: 2, maxBatches: 2, log: silent });
        expect(second).toMatchObject({ deletedInterviews: 3, remaining: 0 });
    });

    test("a failing batch aborts the run with the error (earlier committed batches stay deleted)", async () => {
        const f = fakeStore(old(), 2);
        await expect(purgeExpired({ store: f.store, now: NOW, execute: true, batchSize: 3, log: silent })).rejects.toThrow("boom");
        expect(f.rows.length).toBe(4);
    });

    test("logs contain counts and the cutoff only", async () => {
        const f = fakeStore(old());
        const lines: string[] = [];
        await purgeExpired({ store: f.store, now: NOW, execute: true, log: { log: (m: string) => void lines.push(m) } });
        expect(lines.join("\n")).toMatch(/deleted 7 interview\(s\) and 14 message\(s\)/);
        expect(lines.join("\n")).not.toMatch(/o\d/);
    });
});
