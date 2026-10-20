// Runs the REAL Prisma/Postgres deletion and purge. Skipped unless EVAL_TEST_DATABASE_URL
// is set, and refuses to run unless it points at a local throwaway_* database.
import { afterAll, describe, expect, test } from "bun:test";
import { createSession } from "./session";
import { CONSENT_VERSION } from "./consent";
import { deleteInterviewData } from "./interviewDeletion";
import { DAY_MS, purgeExpired, retentionCutoff } from "./retention";

const url = process.env.EVAL_TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

if (url) {
    const u = new URL(url);
    if (!["127.0.0.1", "localhost"].includes(u.hostname) || !u.pathname.startsWith("/throwaway_")) {
        throw new Error("Refusing to run: EVAL_TEST_DATABASE_URL must be a local throwaway_* database");
    }
    process.env.DATABASE_URL = url;
}
const { prisma } = url ? await import("./db") : ({} as any);
const { prismaDeletionStore } = url ? await import("./deletionStore") : ({} as any);
const { prismaPurgeStore } = url ? await import("./retentionStore") : ({} as any);
const { prismaSessionStore } = url ? await import("./sessionStore") : ({} as any);
const { prismaEvaluationStore } = url ? await import("./evaluationStore") : ({} as any);

const created: string[] = [];
async function interview(data: Record<string, unknown> = {}, messages = 3) {
    const iv = await prisma.interview.create({
        data: { githubMetadata: [], status: "Pre", consentedAt: new Date(), consentVersion: CONSENT_VERSION, ...data },
    });
    created.push(iv.id);
    if (messages) {
        await prisma.message.createMany({
            data: Array.from({ length: messages }, (_, i) => ({ interviewId: iv.id, type: i % 2 ? "User" : "Assistant", message: `private text ${i}` })),
        });
    }
    return iv.id as string;
}
const counts = async (id: string) => ({
    interviews: await prisma.interview.count({ where: { id } }),
    messages: await prisma.message.count({ where: { interviewId: id } }),
});
const silent = { log() {}, warn() {}, error() {} };
const del = (id: string) => deleteInterviewData(id, { store: prismaDeletionStore, endLiveSessions: () => [], hangup: async () => {}, log: silent });

afterAll(async () => {
    if (!url) return;
    await prisma.message.deleteMany({ where: { interviewId: { in: created } } });
    await prisma.interview.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
});

run("hard deletion against real PostgreSQL", () => {
    test("connected to the throwaway database", async () => {
        const [{ db }] = await prisma.$queryRaw`select current_database() as db`;
        expect(db).toBe("throwaway_eval_claim");
    });

    test("deletes the interview and all its messages, and nothing else", async () => {
        const target = await interview({ status: "Done", score: 7, feedback: "{\"x\":1}" }, 4);
        const other = await interview({}, 2);
        expect(await del(target)).toEqual({ interviews: 1, messages: 4 });
        expect(await counts(target)).toEqual({ interviews: 0, messages: 0 });
        expect(await counts(other)).toEqual({ interviews: 1, messages: 2 });
    });

    test("repeat deletion and deleting a nonexistent interview are safe no-ops", async () => {
        const id = await interview();
        await del(id);
        expect(await del(id)).toEqual({ interviews: 0, messages: 0 });
        expect(await del("cccccccc-3333-4333-8333-cccccccccccc")).toEqual({ interviews: 0, messages: 0 });
    });

    test("concurrent deletions of the same interview all succeed and leave nothing", async () => {
        const id = await interview({}, 5);
        const results = await Promise.all(Array.from({ length: 10 }, () => del(id)));
        expect(results.reduce((n, r) => n + r.interviews, 0)).toBe(1);
        expect(await counts(id)).toEqual({ interviews: 0, messages: 0 });
    });

    test("a late transcript write after deletion cannot recreate anything (foreign key)", async () => {
        const id = await interview({}, 1);
        await del(id);
        const late = (async () => prisma.message.createMany({ data: [{ interviewId: id, type: "User", message: "late words", itemId: "item_late" }], skipDuplicates: true }))();
        await expect(late).rejects.toMatchObject({ code: "P2003" }); // the code sideband.ts treats as "interview deleted"
        expect(await counts(id)).toEqual({ interviews: 0, messages: 0 });
        expect(await prisma.message.count({ where: { itemId: "item_late" } })).toBe(0);
    });

    test("an evaluation that finishes after deletion updates nothing", async () => {
        const id = await interview({ status: "Evaluating", evaluationAttempts: 1, evaluationStartedAt: new Date() }, 4);
        const row = await prisma.interview.findUniqueOrThrow({ where: { id } });
        await del(id);
        expect(await prismaEvaluationStore.complete(id, row.evaluationStartedAt, { score: 9, feedback: "late" })).toBe(false);
        expect(await prismaEvaluationStore.fail(id, row.evaluationStartedAt)).toBe(false);
        expect(await counts(id)).toEqual({ interviews: 0, messages: 0 });
    });

    test("a session cannot be started on a deleted interview (404)", async () => {
        const id = await interview({}, 0);
        await del(id);
        let created = 0;
        const r = await createSession(id, "v=0\r\n", {
            store: prismaSessionStore, apiKeyConfigured: true, log: silent,
            createCall: async () => (created++, { callId: "rtc_x", answerSdp: "v=0" }), hangup: async () => {}, startSideband: async () => {},
        });
        expect(r).toMatchObject({ ok: false, status: 404 });
        expect(created).toBe(0);
    });

    test("a failure inside the transaction rolls back: no messages are lost", async () => {
        const id = await interview({}, 3);
        await prisma.$executeRawUnsafe(`create or replace function t_block_delete() returns trigger as $$ begin raise exception 'blocked for test'; end $$ language plpgsql`);
        await prisma.$executeRawUnsafe(`create trigger t_block_interview_delete before delete on "Interview" for each row when (old.id = '${id}') execute function t_block_delete()`);
        try {
            await expect(del(id)).rejects.toThrow();
            expect(await counts(id)).toEqual({ interviews: 1, messages: 3 }); // messages were deleted first, then rolled back
        } finally {
            await prisma.$executeRawUnsafe(`drop trigger if exists t_block_interview_delete on "Interview"`);
            await prisma.$executeRawUnsafe(`drop function if exists t_block_delete()`);
        }
        expect(await del(id)).toEqual({ interviews: 1, messages: 3 }); // and works once unblocked
    });
});

run("30-day purge against real PostgreSQL", () => {
    // Fixed "now" captured once so row ages and the purge cutoff are exactly aligned.
    const NOW = new Date();
    const cutoff = retentionCutoff(NOW);
    const aged = (offsetMs: number) => new Date(cutoff.getTime() + offsetMs);

    test("boundary: strictly older than 30 days is deleted; exactly 30 days and newer are kept", async () => {
        const older = await interview({ createdAt: aged(-1) }, 2);
        const muchOlder = await interview({ createdAt: new Date(NOW.getTime() - 400 * DAY_MS) }, 1);
        const exact = await interview({ createdAt: aged(0) }, 2);
        const newer = await interview({ createdAt: aged(1000) }, 2);
        const fresh = await interview({}, 2);

        const dry = await purgeExpired({ store: prismaPurgeStore, now: NOW, log: silent });
        expect(dry).toMatchObject({ mode: "dry-run", deletedInterviews: 0 });
        expect(dry.expired).toBeGreaterThanOrEqual(2);
        for (const id of [older, muchOlder, exact, newer, fresh]) expect((await counts(id)).interviews).toBe(1); // dry run changed nothing

        const result = await purgeExpired({ store: prismaPurgeStore, now: NOW, execute: true, log: silent });
        expect(result.deletedInterviews).toBeGreaterThanOrEqual(2);
        expect(result.remaining).toBe(0);
        expect(await counts(older)).toEqual({ interviews: 0, messages: 0 });
        expect(await counts(muchOlder)).toEqual({ interviews: 0, messages: 0 });
        expect(await counts(exact)).toEqual({ interviews: 1, messages: 2 });
        expect(await counts(newer)).toEqual({ interviews: 1, messages: 2 });
        expect(await counts(fresh)).toEqual({ interviews: 1, messages: 2 });
    });

    test("removes evaluation data (score, feedback) with the interview, and a second run is a no-op", async () => {
        const id = await interview({ createdAt: aged(-DAY_MS), status: "Done", score: 8, feedback: "{\"summary\":\"private\"}" }, 3);
        await purgeExpired({ store: prismaPurgeStore, now: NOW, execute: true, log: silent });
        expect(await counts(id)).toEqual({ interviews: 0, messages: 0 });
        const again = await purgeExpired({ store: prismaPurgeStore, now: NOW, execute: true, log: silent });
        expect(again).toMatchObject({ deletedInterviews: 0, deletedMessages: 0, remaining: 0 });
    });

    test("bounded batches: maxBatches * batchSize per run, the rest on the next run", async () => {
        const ids = [];
        for (let i = 0; i < 5; i++) ids.push(await interview({ createdAt: aged(-(i + 1) * DAY_MS) }, 1));
        const first = await purgeExpired({ store: prismaPurgeStore, now: NOW, execute: true, batchSize: 2, maxBatches: 2, log: silent });
        expect(first.deletedInterviews).toBe(4);
        expect(first.remaining).toBe(1);
        const second = await purgeExpired({ store: prismaPurgeStore, now: NOW, execute: true, batchSize: 2, maxBatches: 2, log: silent });
        expect(second.deletedInterviews).toBe(1);
        for (const id of ids) expect(await counts(id)).toEqual({ interviews: 0, messages: 0 });
    });

    test("a failing batch rolls back completely (nothing half-deleted) and the next run succeeds", async () => {
        const good = await interview({ createdAt: aged(-3 * DAY_MS) }, 2);
        const poisoned = await interview({ createdAt: aged(-2 * DAY_MS) }, 2);
        await prisma.$executeRawUnsafe(`create or replace function t_block_delete() returns trigger as $$ begin raise exception 'blocked for test'; end $$ language plpgsql`);
        await prisma.$executeRawUnsafe(`create trigger t_block_interview_delete before delete on "Interview" for each row when (old.id = '${poisoned}') execute function t_block_delete()`);
        try {
            await expect(purgeExpired({ store: prismaPurgeStore, now: NOW, execute: true, batchSize: 10, log: silent })).rejects.toThrow();
            expect(await counts(good)).toEqual({ interviews: 1, messages: 2 });
            expect(await counts(poisoned)).toEqual({ interviews: 1, messages: 2 });
        } finally {
            await prisma.$executeRawUnsafe(`drop trigger if exists t_block_interview_delete on "Interview"`);
            await prisma.$executeRawUnsafe(`drop function if exists t_block_delete()`);
        }
        const retry = await purgeExpired({ store: prismaPurgeStore, now: NOW, execute: true, log: silent });
        expect(retry.remaining).toBe(0);
        expect(await counts(good)).toEqual({ interviews: 0, messages: 0 });
        expect(await counts(poisoned)).toEqual({ interviews: 0, messages: 0 });
    });
});
