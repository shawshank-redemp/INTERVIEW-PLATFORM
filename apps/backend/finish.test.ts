import { describe, expect, test } from "bun:test";
import { describeInterview, resolveResult, type EvaluationStore, type InterviewRecord } from "./evaluation";
import { finishInterview } from "./finish";

const t0 = new Date("2026-01-01T00:00:00Z");
const A = (m: string) => ({ type: "Assistant" as const, message: m, createdAt: t0 });
const U = (m: string) => ({ type: "User" as const, message: m, createdAt: t0 });
const full = [A("Tell me about it."), U("I built a realtime interview platform."), A("Scale?"), U("Stateless services and a connection pool.")];

const row = (o: Partial<InterviewRecord> = {}): InterviewRecord => ({
    id: "iv", status: "InProgress", score: 0, feedback: null,
    evaluationStartedAt: null, evaluationAttempts: 0, conversations: full, ...o,
});

function harness(snapshots: InterviewRecord[]) {
    const log = { loads: 0, sleeps: [] as number[], claims: 0, evaluations: 0, incomplete: 0 };
    const store: EvaluationStore = {
        async claim() { log.claims++; return new Date(); },
        async complete() { return true; },
        async fail() { return true; },
        async failIfExhausted() { return false; },
        async markIncomplete() { log.incomplete++; },
    };
    const deps = {
        load: async () => snapshots[Math.min(log.loads++, snapshots.length - 1)] ?? null,
        resolve: (i: InterviewRecord) =>
            resolveResult(i, { store, evaluate: async () => (log.evaluations++, { score: 6, feedback: "f" }), timeoutMs: 1000, log: { error() {} } }),
        settleMs: 3000,
        sleep: async (ms: number) => void log.sleeps.push(ms),
    };
    return { log, finish: () => finishInterview("iv", deps) };
}

describe("describeInterview (GET /result) is read-only", () => {
    test("never reports Evaluating-by-claim: in-progress interviews just report their status", () => {
        expect(describeInterview(row({ status: "InProgress" }))).toMatchObject({ status: "InProgress", score: 0, feedback: null });
        expect(describeInterview(row({ status: "Pre" })).status).toBe("Pre");
        expect(describeInterview(row({ status: "Evaluating" })).status).toBe("Evaluating");
        expect(describeInterview(row({ status: "Failed" })).status).toBe("Failed");
    });

    test("Done / Incomplete", () => {
        expect(describeInterview(row({ status: "Done", score: 7, feedback: "{}" }))).toMatchObject({ status: "Done", score: 7 });
        expect(describeInterview(row({ status: "Done", feedback: null })).status).toBe("Incomplete");
    });

    test("includes the transcript, in the stored (chronological) order", () => {
        expect(describeInterview(row()).transcript.map((m) => m.content)).toEqual(full.map((m) => m.message));
    });
});

describe("finishInterview (POST /finish)", () => {
    test("starts exactly one evaluation for an in-progress interview, after the settle delay", async () => {
        const h = harness([row()]);
        const r = await h.finish();
        expect(h.log.sleeps).toEqual([3000]);
        expect(r!.status).toBe("Evaluating");
        expect(h.log.claims).toBe(1);
    });

    test("reloads after the delay so a late final transcription counts", async () => {
        // At request time only 1 substantive user message exists; the last arrives during the settle delay.
        const early = row({ conversations: [A("Q"), U("I built a realtime interview platform.")] });
        const h = harness([early, row()]);
        const r = await h.finish();
        expect(r!.status).toBe("Evaluating"); // not wrongly Incomplete
        expect(h.log.incomplete).toBe(0);
        expect(h.log.claims).toBe(1);
    });

    test("a genuinely short interview is Incomplete and never evaluated", async () => {
        const h = harness([row({ conversations: [A("Hello"), U("Hi")] })]);
        expect((await h.finish())!.status).toBe("Incomplete");
        expect(h.log.evaluations).toBe(0);
    });

    test("repeating it for an interview already evaluating/done/failed is quick and starts nothing", async () => {
        for (const status of ["Evaluating", "Done", "Failed"] as const) {
            const h = harness([row({ status, evaluationStartedAt: new Date(), evaluationAttempts: 1, feedback: status === "Done" ? "{}" : null })]);
            await h.finish();
            expect(h.log.sleeps).toEqual([]); // no settle delay
            expect(h.log.claims).toBe(0);
        }
    });

    test("unknown interview returns null (404)", async () => {
        const h = harness([]);
        expect(await h.finish()).toBeNull();
    });
});
