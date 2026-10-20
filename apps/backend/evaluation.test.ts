import { describe, expect, test } from "bun:test";
import {
    EVALUATION_LEASE_MS,
    EVALUATION_MAX_ATTEMPTS,
    resolveResult,
    type EvaluationStore,
    type InterviewRecord,
} from "./evaluation";

const t0 = new Date("2026-01-01T00:00:00.000Z");
const at = (ms: number) => new Date(t0.getTime() + ms);
const silent = { error() {} };

const conversations = [
    { type: "Assistant" as const, message: "Tell me about your project.", createdAt: t0 },
    { type: "User" as const, message: "I built a realtime interview platform.", createdAt: t0 },
    { type: "Assistant" as const, message: "How did you scale it?", createdAt: t0 },
    { type: "User" as const, message: "Stateless services and a connection pool.", createdAt: t0 },
];

// In-memory table whose methods apply the same predicates as evaluationStore.ts.
// Every method yields first so concurrent callers genuinely interleave.
function fakeDb(initial: Partial<InterviewRecord> = {}) {
    const row = {
        id: "iv1", status: "Pre", score: 0, feedback: null,
        evaluationStartedAt: null, evaluationAttempts: 0, conversations,
        ...initial,
    } as InterviewRecord;
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const snapshot = () => ({ ...row });
    const store: EvaluationStore = {
        async claim(_id, observed, now) {
            await tick();
            const leaseOk = row.status === "Evaluating" && row.evaluationStartedAt !== null &&
                row.evaluationStartedAt.getTime() < now.getTime() - EVALUATION_LEASE_MS;
            const evaluable = row.status === "Pre" || row.status === "InProgress" || leaseOk;
            if (!evaluable || row.evaluationAttempts !== observed || row.evaluationAttempts >= EVALUATION_MAX_ATTEMPTS) return null;
            row.status = "Evaluating"; row.evaluationStartedAt = now; row.evaluationAttempts++;
            return now;
        },
        async complete(_id, token, r) {
            await tick();
            if (row.status !== "Evaluating" || row.evaluationStartedAt?.getTime() !== token.getTime()) return false;
            Object.assign(row, { status: "Done", score: r.score, feedback: r.feedback });
            return true;
        },
        async fail(_id, token) {
            await tick();
            if (row.status !== "Evaluating" || row.evaluationStartedAt?.getTime() !== token.getTime()) return false;
            row.status = "Failed";
            return true;
        },
        async failIfExhausted(_id, now) {
            await tick();
            if (row.status !== "Evaluating" || row.evaluationAttempts < EVALUATION_MAX_ATTEMPTS ||
                !(row.evaluationStartedAt!.getTime() < now.getTime() - EVALUATION_LEASE_MS)) return false;
            row.status = "Failed";
            return true;
        },
        async markIncomplete() {
            await tick();
            if (row.status === "Pre" || row.status === "InProgress") Object.assign(row, { status: "Done", feedback: null, score: 0 });
        },
    };
    return { row, store, snapshot };
}

function poll(db: ReturnType<typeof fakeDb>, evaluate: any, nowMs = 0, timeoutMs = 1000) {
    return resolveResult(db.snapshot(), { store: db.store, evaluate, now: () => at(nowMs), timeoutMs, log: silent });
}
const ok = async () => ({ score: 7, feedback: '{"summary":"good"}' });

describe("result evaluation", () => {
    test("successful evaluation: first poll claims and returns Evaluating, next poll returns Done", async () => {
        const db = fakeDb();
        const first = await poll(db, ok);
        expect(first.response.status).toBe("Evaluating");
        expect(first.response.transcript).toHaveLength(4); // transcript returned while evaluating
        await first.background;
        const second = await poll(db, ok);
        expect(second.response).toMatchObject({ status: "Done", score: 7, feedback: '{"summary":"good"}' });
        expect(second.background).toBeUndefined();
    });

    test("repeated polling while one evaluation is running starts exactly one", async () => {
        const db = fakeDb();
        let calls = 0;
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const slow = async () => { calls++; await gate; return { score: 5, feedback: "f" }; };
        const first = await poll(db, slow);
        for (let i = 0; i < 10; i++) {
            const r = await poll(db, slow, 5_000 * (i + 1) - 1); // still inside the lease
            expect(r.response.status).toBe("Evaluating");
            expect(r.background).toBeUndefined();
        }
        release();
        await first.background;
        expect(calls).toBe(1);
    });

    test("simultaneous requests: only one wins the claim", async () => {
        const db = fakeDb();
        let calls = 0;
        const counting = async () => { calls++; return { score: 6, feedback: "f" }; };
        // 25 requests all read the same Pre snapshot, then race to claim.
        const results = await Promise.all(Array.from({ length: 25 }, () => poll(db, counting)));
        await Promise.all(results.map((r) => r.background));
        expect(results.filter((r) => r.background).length).toBe(1);
        expect(results.every((r) => r.response.status === "Evaluating")).toBe(true);
        expect(calls).toBe(1);
        expect(db.row).toMatchObject({ status: "Done", score: 6, evaluationAttempts: 1 });
    });

    test("provider error: not retried by every poll, retried after the lease, then succeeds", async () => {
        const db = fakeDb();
        let calls = 0;
        const flaky = async () => { calls++; if (calls === 1) throw new Error("429"); return { score: 8, feedback: "f" }; };
        const first = await poll(db, flaky);
        await first.background;
        expect(db.row.status).toBe("Evaluating"); // claim kept; lease expiry is the retry delay

        for (const ms of [1_000, 30_000, EVALUATION_LEASE_MS - 1]) {
            const r = await poll(db, flaky, ms);
            expect(r.background).toBeUndefined(); // polls inside the lease never start work
        }
        expect(calls).toBe(1);

        const retry = await poll(db, flaky, EVALUATION_LEASE_MS + 1);
        await retry.background;
        expect(calls).toBe(2);
        expect(db.row).toMatchObject({ status: "Done", score: 8, evaluationAttempts: 2 });
    });

    test("timeout: a hanging evaluation call is abandoned and the interview is not stuck", async () => {
        const db = fakeDb();
        let aborted = false;
        const hang = (_m: unknown, signal: AbortSignal) => {
            signal.addEventListener("abort", () => (aborted = true));
            return new Promise<never>(() => {});
        };
        const first = await poll(db, hang, 0, 20);
        await first.background; // resolves via the timeout, not by hanging
        expect(aborted).toBe(true);
        const retry = await poll(db, ok, EVALUATION_LEASE_MS + 1);
        await retry.background;
        expect(db.row.status).toBe("Done");
    });

    test("attempts exhausted: ends in Failed and stops evaluating", async () => {
        const db = fakeDb();
        let calls = 0;
        const alwaysFails = async () => { calls++; throw new Error("down"); };
        for (let i = 0; i < EVALUATION_MAX_ATTEMPTS; i++) {
            const r = await poll(db, alwaysFails, i * (EVALUATION_LEASE_MS + 1));
            await r.background;
        }
        expect(calls).toBe(EVALUATION_MAX_ATTEMPTS);
        expect(db.row.status).toBe("Failed");
        const later = await poll(db, alwaysFails, 10 * EVALUATION_LEASE_MS);
        expect(later.response.status).toBe("Failed");
        expect(later.background).toBeUndefined();
        expect(calls).toBe(EVALUATION_MAX_ATTEMPTS);
    });

    test("process died during the last attempt: next poll after the lease marks Failed", async () => {
        const db = fakeDb({ status: "Evaluating", evaluationAttempts: EVALUATION_MAX_ATTEMPTS, evaluationStartedAt: t0 });
        const r = await poll(db, ok, EVALUATION_LEASE_MS + 1);
        expect(r.response.status).toBe("Failed");
        expect(db.row.status).toBe("Failed");
    });

    test("a worker whose lease was taken over cannot overwrite the newer result", async () => {
        const db = fakeDb();
        let releaseOld!: () => void;
        const oldGate = new Promise<void>((r) => (releaseOld = r));
        const oldWorker = await poll(db, async () => { await oldGate; return { score: 1, feedback: "stale" }; }, 0, 10_000);
        const newWorker = await poll(db, async () => ({ score: 9, feedback: "fresh" }), EVALUATION_LEASE_MS + 1);
        await newWorker.background;
        releaseOld();
        await oldWorker.background;
        expect(db.row).toMatchObject({ status: "Done", score: 9, feedback: "fresh" });
    });

    test("insufficient transcript is Incomplete and never reaches the evaluator", async () => {
        const db = fakeDb({ conversations: [conversations[0]!, { type: "User", message: "Hi", createdAt: t0 }] });
        let calls = 0;
        const r = await poll(db, async () => { calls++; return { score: 1, feedback: "x" }; });
        expect(r.response.status).toBe("Incomplete");
        expect(calls).toBe(0);
        expect((await poll(db, ok)).response.status).toBe("Incomplete");
    });
});
