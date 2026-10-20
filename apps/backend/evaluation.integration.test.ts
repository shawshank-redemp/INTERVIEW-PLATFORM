// Runs the REAL Prisma/Postgres claim logic. Skipped unless EVAL_TEST_DATABASE_URL
// is set, and refuses to run unless it points at a local throwaway database.
import { afterAll, describe, expect, test } from "bun:test";
import { EVALUATION_LEASE_MS, EVALUATION_MAX_ATTEMPTS, resolveResult } from "./evaluation";

const url = process.env.EVAL_TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

if (url) {
    const u = new URL(url);
    if (!["127.0.0.1", "localhost"].includes(u.hostname) || !u.pathname.startsWith("/throwaway_")) {
        throw new Error("Refusing to run: EVAL_TEST_DATABASE_URL must be a local throwaway_* database");
    }
    process.env.DATABASE_URL = url; // set before db.ts is imported below
}

const { prisma } = url ? await import("./db") : ({} as any);
const { prismaEvaluationStore: store } = url ? await import("./evaluationStore") : ({} as any);

const created: string[] = [];
async function newInterview(overrides: Record<string, unknown> = {}) {
    const iv = await prisma.interview.create({ data: { githubMetadata: [], status: "Pre", ...overrides } });
    created.push(iv.id);
    const base = Date.now();
    const turns: ["Assistant" | "User", string][] = [
        ["Assistant", "Tell me about your project."], ["User", "I built a realtime interview platform."],
        ["Assistant", "How did you scale it?"], ["User", "Stateless services and a connection pool."],
    ];
    await prisma.message.createMany({
        data: turns.map(([type, message], i) => ({ interviewId: iv.id, type, message, createdAt: new Date(base + i) })),
    });
    return iv.id as string;
}
const load = (id: string) =>
    prisma.interview.findFirst({
        where: { id },
        include: { conversations: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
    });
const row = (id: string) => prisma.interview.findUniqueOrThrow({ where: { id } });
const expireLease = (id: string) =>
    prisma.interview.update({ where: { id }, data: { evaluationStartedAt: new Date(Date.now() - EVALUATION_LEASE_MS - 1000) } });

function counter(result = { score: 7, feedback: '{"ok":true}' }) {
    const c = { calls: 0, evaluate: async () => { c.calls++; await new Promise((r) => setTimeout(r, 20)); return result; } };
    return c;
}
const poll = async (id: string, c: { evaluate: any }, timeoutMs = 5000) =>
    resolveResult((await load(id))!, { store, evaluate: c.evaluate, timeoutMs, log: { error() {} } });

afterAll(async () => {
    if (!url) return;
    await prisma.message.deleteMany({ where: { interviewId: { in: created } } });
    await prisma.interview.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
});

run("evaluation claim against real PostgreSQL", () => {
    test("sanity: connected to the throwaway database", async () => {
        const [{ db }] = await prisma.$queryRaw`select current_database() as db`;
        expect(db).toBe("throwaway_eval_claim");
    });

    test("50 concurrent store.claim calls on one interview: exactly one wins", async () => {
        const id = await newInterview();
        const tokens = await Promise.all(Array.from({ length: 50 }, () => store.claim(id, 0, new Date())));
        expect(tokens.filter(Boolean)).toHaveLength(1);
        expect(await row(id)).toMatchObject({ status: "Evaluating", evaluationAttempts: 1 });
    });

    test("50 concurrent GET-equivalents (read, claim, evaluate): one evaluation call, then Done", async () => {
        const id = await newInterview();
        const c = counter();
        const results = await Promise.all(Array.from({ length: 50 }, () => poll(id, c)));
        await Promise.all(results.map((r) => r.background));
        expect(results.filter((r) => r.background)).toHaveLength(1);
        expect(c.calls).toBe(1);
        expect(await row(id)).toMatchObject({ status: "Done", score: 7, evaluationAttempts: 1 });
    });

    test("repeated polling: none while running, none after Done", async () => {
        const id = await newInterview();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let calls = 0;
        const slow = { evaluate: async () => { calls++; await gate; return { score: 5, feedback: "f" }; } };
        const first = await poll(id, slow);
        for (let i = 0; i < 10; i++) {
            const r = await poll(id, slow);
            expect(r.response.status).toBe("Evaluating");
            expect(r.background).toBeUndefined();
        }
        release();
        await first.background;
        for (let i = 0; i < 5; i++) expect((await poll(id, slow)).response.status).toBe("Done");
        expect(calls).toBe(1);
        expect((await row(id)).evaluationAttempts).toBe(1);
    });

    test("expired lease permits exactly one retry, even with concurrent pollers", async () => {
        const id = await newInterview();
        const failing = { calls: 0, evaluate: async () => { failing.calls++; throw new Error("provider 429"); } };
        await (await poll(id, failing)).background;
        expect((await row(id)).status).toBe("Evaluating");
        // inside the lease: nobody retries
        const early = await Promise.all(Array.from({ length: 20 }, () => poll(id, failing)));
        expect(early.some((r) => r.background)).toBe(false);
        expect(failing.calls).toBe(1);
        // after the lease: 30 concurrent pollers, one retry
        await expireLease(id);
        const good = counter({ score: 8, feedback: "retry-ok" });
        const late = await Promise.all(Array.from({ length: 30 }, () => poll(id, good)));
        await Promise.all(late.map((r) => r.background));
        expect(late.filter((r) => r.background)).toHaveLength(1);
        expect(good.calls).toBe(1);
        expect(await row(id)).toMatchObject({ status: "Done", score: 8, feedback: "retry-ok", evaluationAttempts: 2 });
    });

    test("stale attempt cannot complete or fail a newer attempt", async () => {
        const id = await newInterview();
        const tokenA = await store.claim(id, 0, new Date(Date.now() - 1000));
        expect(tokenA).not.toBeNull();
        await expireLease(id);
        const tokenB = await store.claim(id, 1, new Date());
        expect(tokenB).not.toBeNull();
        expect(await store.claim(id, 1, new Date())).toBeNull(); // stale observer loses the CAS
        expect(await store.fail(id, tokenA)).toBe(false);
        expect(await store.complete(id, tokenA, { score: 1, feedback: "stale" })).toBe(false);
        expect(await row(id)).toMatchObject({ status: "Evaluating" });
        expect(await store.complete(id, tokenB, { score: 9, feedback: "fresh" })).toBe(true);
        expect(await store.complete(id, tokenA, { score: 1, feedback: "stale" })).toBe(false);
        expect(await row(id)).toMatchObject({ status: "Done", score: 9, feedback: "fresh" });
    });

    test("attempts exhausted: ends in Failed and stops evaluating", async () => {
        const id = await newInterview();
        const failing = { calls: 0, evaluate: async () => { failing.calls++; throw new Error("down"); } };
        for (let i = 0; i < EVALUATION_MAX_ATTEMPTS; i++) {
            await (await poll(id, failing)).background;
            if (i < EVALUATION_MAX_ATTEMPTS - 1) await expireLease(id);
        }
        expect(failing.calls).toBe(EVALUATION_MAX_ATTEMPTS);
        expect(await row(id)).toMatchObject({ status: "Failed", evaluationAttempts: EVALUATION_MAX_ATTEMPTS });
        await expireLease(id);
        const after = await poll(id, failing);
        expect(after.response.status).toBe("Failed");
        expect(failing.calls).toBe(EVALUATION_MAX_ATTEMPTS);
    });

    test("crash during the last attempt: lease expiry then Failed (concurrent pollers safe)", async () => {
        const id = await newInterview({
            status: "Evaluating", evaluationAttempts: EVALUATION_MAX_ATTEMPTS,
            evaluationStartedAt: new Date(Date.now() - EVALUATION_LEASE_MS - 1000),
        });
        const c = counter();
        const rs = await Promise.all(Array.from({ length: 10 }, () => poll(id, c)));
        expect(rs.some((r) => r.background)).toBe(false);
        expect(c.calls).toBe(0);
        expect((await row(id)).status).toBe("Failed");
    });

    test("insufficient transcript: Incomplete, evaluator never called", async () => {
        const iv = await prisma.interview.create({ data: { githubMetadata: [], status: "Pre" } });
        created.push(iv.id);
        await prisma.message.create({ data: { interviewId: iv.id, type: "User", message: "Hi" } });
        const c = counter();
        const rs = await Promise.all(Array.from({ length: 10 }, () => poll(iv.id, c)));
        expect(rs.every((r) => r.response.status === "Incomplete")).toBe(true);
        expect(c.calls).toBe(0);
        expect(await row(iv.id)).toMatchObject({ status: "Done", score: 0, feedback: null });
    });
});
