import { describe, expect, test } from "bun:test";
import {
    calculateResult, DEFAULT_EVAL_MODEL, EVALUATION_JSON_SCHEMA, EvaluationError, parseEvaluationResponse,
} from "./result";
import {
    EVALUATION_LEASE_MS, EVALUATION_MAX_ATTEMPTS, resolveResult, type EvaluationStore, type InterviewRecord,
} from "./evaluation";
import { describeError } from "./logging";

const SECRET_TEXT = "PRIVATE-SALARY-AND-EMPLOYER-DETAILS";
const t0 = new Date("2026-01-01T00:00:00Z");
const transcript = [
    { type: "Assistant" as const, message: "Tell me about your project.", createdAt: t0 },
    { type: "User" as const, message: `I built a realtime platform. ${SECRET_TEXT}`, createdAt: t0 },
    { type: "Assistant" as const, message: "How did you scale it?", createdAt: t0 },
    { type: "User" as const, message: "Stateless services and a connection pool.", createdAt: t0 },
];

const goodEvaluation = {
    score: 7, summary: "Solid.",
    categories: { technicalKnowledge: 7, projectUnderstanding: 8, problemSolving: 6, communication: 7, confidence: 6 },
    strengths: ["Clear on trade-offs"], areasForImprovement: ["More metrics"], learningRecommendations: ["Load testing"],
    feedbackSections: { technicalFeedback: "t", communicationFeedback: "c", overallVerdict: "v" },
};
const completed = (text: string) => ({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }] });
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fetchReturning = (res: () => Response | Promise<Response>) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => (calls.push({ url, init }), res())) as unknown as typeof fetch;
    return { calls, fetchImpl };
};
const kindOf = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof EvaluationError ? e.kind + (e.providerStatus ?? "") : `other:${e}`));

describe("OpenAI evaluation request", () => {
    test("uses the Responses API with store:false, a strict JSON schema, bearer auth and the configured model", async () => {
        const f = fetchReturning(() => reply(completed(JSON.stringify(goodEvaluation))));
        const r = await calculateResult(transcript, undefined, { fetchImpl: f.fetchImpl, apiKey: "sk-test-key-123" });
        const { url, init } = f.calls[0]!;
        const body = JSON.parse(init.body as string);
        expect(url).toBe("https://api.openai.com/v1/responses");
        expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test-key-123");
        expect(body.store).toBe(false);
        expect(body.model).toBe(DEFAULT_EVAL_MODEL);
        expect(body.text.format).toMatchObject({ type: "json_schema", name: "interview_evaluation", strict: true });
        expect(body.text.format.schema).toEqual(EVALUATION_JSON_SCHEMA);
        expect(body.input).toContain("I built a realtime platform."); // both sides of the transcript are sent
        expect(body.input).toContain("Tell me about your project.");
        expect(r.score).toBe(7);
    });

    test("model comes from OPENAI_EVAL_MODEL / deps", async () => {
        const f = fetchReturning(() => reply(completed(JSON.stringify(goodEvaluation))));
        await calculateResult(transcript, undefined, { fetchImpl: f.fetchImpl, apiKey: "k", model: "custom-model" });
        expect(JSON.parse(f.calls[0]!.init.body as string).model).toBe("custom-model");
    });

    test("the JSON schema follows OpenAI's strict-mode rules", () => {
        const walk = (node: any, path: string) => {
            if (node && typeof node === "object") {
                for (const bad of ["allOf", "not", "if", "then", "else", "dependentRequired", "dependentSchemas", "$ref", "$schema"]) expect(`${path}.${bad}:${bad in node}`).toBe(`${path}.${bad}:false`);
                if (node.type === "object") {
                    expect(node.additionalProperties).toBe(false);
                    expect([...(node.required ?? [])].sort()).toEqual(Object.keys(node.properties).sort()); // every field required
                }
                Object.entries(node).forEach(([k, v]) => walk(v, `${path}.${k}`));
            }
        };
        expect((EVALUATION_JSON_SCHEMA as any).type).toBe("object");
        walk(EVALUATION_JSON_SCHEMA, "$");
    });
});

describe("OpenAI evaluation results", () => {
    test("success keeps the existing { score, feedback } contract (feedback = JSON without score)", async () => {
        const f = fetchReturning(() => reply(completed(JSON.stringify(goodEvaluation))));
        const r = await calculateResult(transcript, undefined, { fetchImpl: f.fetchImpl, apiKey: "k" });
        expect(r.score).toBe(7);
        const feedback = JSON.parse(r.feedback);
        expect(feedback.score).toBeUndefined();
        expect(feedback).toMatchObject({ summary: "Solid.", categories: { communication: 7 } });
    });

    test("malformed output is rejected: not JSON, wrong shape, out-of-range, empty, missing", () => {
        const cases: unknown[] = [
            completed("not json at all"),
            completed("{}"),
            completed(JSON.stringify({ ...goodEvaluation, score: 11 })),
            completed(JSON.stringify({ ...goodEvaluation, strengths: [] })),
            completed(""),
            { status: "completed", output: [] },
            { status: "completed" },
            { status: "completed", output: [{ type: "reasoning", summary: [] }] },
            null,
        ];
        for (const c of cases) expect(() => parseEvaluationResponse(c)).toThrow(EvaluationError);
        for (const c of cases) {
            try { parseEvaluationResponse(c); } catch (e) { expect((e as EvaluationError).kind).toBe("malformed"); }
        }
    });

    test("refusal and incomplete responses are distinct failures", () => {
        const refusal = { status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: `I cannot ${SECRET_TEXT}` }] }] };
        expect(() => parseEvaluationResponse(refusal)).toThrow(expect.objectContaining({ kind: "refusal" }));
        expect(() => parseEvaluationResponse({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } })).toThrow(expect.objectContaining({ kind: "incomplete" }));
        expect(() => parseEvaluationResponse({ status: "failed" })).toThrow(expect.objectContaining({ kind: "provider" }));
    });
});

describe("OpenAI evaluation failures", () => {
    const deps = (fetchImpl: typeof fetch, signal?: AbortSignal) => calculateResult(transcript, signal, { fetchImpl, apiKey: "k" });

    test("provider HTTP errors carry the status only", async () => {
        for (const status of [400, 401, 429, 500, 503]) {
            const f = fetchReturning(() => reply({ error: { message: `leak ${SECRET_TEXT}` } }, status));
            expect(await kindOf(deps(f.fetchImpl))).toBe(`provider${status}`);
        }
    });

    test("network failure", async () => {
        const f = fetchReturning(() => { throw new TypeError(`fetch failed ${SECRET_TEXT}`); });
        expect(await kindOf(deps(f.fetchImpl))).toBe("network");
    });

    test("timeout: an aborted signal ends a hanging request as 'timeout'", async () => {
        const hang = (async (_u: string, init: RequestInit) => new Promise((_, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))) as unknown as typeof fetch;
        const controller = new AbortController();
        const p = kindOf(deps(hang, controller.signal));
        setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 20);
        expect(await p).toBe("timeout");
    });

    test("no API key is 'not_configured' and never calls the network", async () => {
        const f = fetchReturning(() => reply({}));
        const saved = process.env.OPENAI_KEY;
        delete process.env.OPENAI_KEY;
        expect(await kindOf(calculateResult(transcript, undefined, { fetchImpl: f.fetchImpl }))).toBe("not_configured");
        if (saved) process.env.OPENAI_KEY = saved;
        expect(f.calls.length).toBe(0);
    });

    test("nothing from the transcript, the provider body or the key reaches error messages or sanitized logs", async () => {
        const scenarios: (() => Promise<unknown>)[] = [
            () => deps(fetchReturning(() => reply({ error: { message: `leak ${SECRET_TEXT}` } }, 500)).fetchImpl),
            () => deps(fetchReturning(() => reply(completed(`{"oops": "${SECRET_TEXT}"`))).fetchImpl),
            () => deps(fetchReturning(() => reply(completed(JSON.stringify({ ...goodEvaluation, score: `${SECRET_TEXT}` })))).fetchImpl),
            () => deps(fetchReturning(() => { throw new Error(`boom ${SECRET_TEXT} sk-abcdef1234567890`); }).fetchImpl),
        ];
        for (const run of scenarios) {
            const err = await run().then(() => null, (e) => e as Error);
            expect(err).toBeInstanceOf(EvaluationError);
            const surface = `${err!.message}|${err!.name}|${describeError(err)}|${JSON.stringify(err)}`;
            expect(surface).not.toMatch(/PRIVATE-SALARY|sk-abcdef|leak/);
        }
    });
});

// ---- the real evaluator wired into the existing state machine (mocked OpenAI)

function fakeStore(initial: Partial<InterviewRecord> = {}) {
    const row = { id: "iv", status: "InProgress", score: 0, feedback: null, evaluationStartedAt: null, evaluationAttempts: 0, conversations: transcript, ...initial } as InterviewRecord;
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const store: EvaluationStore = {
        async claim(_i, observed, now) {
            await tick();
            const leaseOk = row.status === "Evaluating" && row.evaluationStartedAt !== null && row.evaluationStartedAt.getTime() < now.getTime() - EVALUATION_LEASE_MS;
            if (!(row.status === "Pre" || row.status === "InProgress" || leaseOk) || row.evaluationAttempts !== observed || row.evaluationAttempts >= EVALUATION_MAX_ATTEMPTS) return null;
            Object.assign(row, { status: "Evaluating", evaluationStartedAt: now, evaluationAttempts: row.evaluationAttempts + 1 });
            return now;
        },
        async complete(_i, token, r) { await tick(); if (row.status !== "Evaluating" || row.evaluationStartedAt?.getTime() !== token.getTime()) return false; Object.assign(row, { status: "Done", score: r.score, feedback: r.feedback }); return true; },
        async fail(_i, token) { await tick(); if (row.status !== "Evaluating" || row.evaluationStartedAt?.getTime() !== token.getTime()) return false; row.status = "Failed"; return true; },
        async failIfExhausted() { return false; },
        async markIncomplete() {},
    };
    return { row, store };
}
const poll = (db: ReturnType<typeof fakeStore>, fetchImpl: typeof fetch, nowMs = 0, timeoutMs = 1000) =>
    resolveResult({ ...db.row }, {
        store: db.store, now: () => new Date(t0.getTime() + nowMs), timeoutMs, log: { error() {} },
        evaluate: (messages, signal) => calculateResult(messages, signal, { fetchImpl, apiKey: "k" }),
    });

describe("evaluation state machine with the OpenAI evaluator", () => {
    test("successful evaluation completes the interview", async () => {
        const db = fakeStore();
        const f = fetchReturning(() => reply(completed(JSON.stringify(goodEvaluation))));
        await (await poll(db, f.fetchImpl)).background;
        expect(db.row).toMatchObject({ status: "Done", score: 7 });
    });

    test("25 simultaneous polls make exactly one OpenAI request (duplicate protection)", async () => {
        const db = fakeStore();
        const f = fetchReturning(() => reply(completed(JSON.stringify(goodEvaluation))));
        const results = await Promise.all(Array.from({ length: 25 }, () => poll(db, f.fetchImpl)));
        await Promise.all(results.map((r) => r.background));
        expect(f.calls.length).toBe(1);
        expect(db.row.status).toBe("Done");
    });

    test("provider failure is retried only after the lease, then succeeds", async () => {
        const db = fakeStore();
        let n = 0;
        const f = fetchReturning(() => (++n === 1 ? reply({}, 500) : reply(completed(JSON.stringify(goodEvaluation)))));
        await (await poll(db, f.fetchImpl)).background;
        expect(db.row.status).toBe("Evaluating");
        for (const ms of [1000, EVALUATION_LEASE_MS - 1]) expect((await poll(db, f.fetchImpl, ms)).background).toBeUndefined();
        expect(f.calls.length).toBe(1);
        await (await poll(db, f.fetchImpl, EVALUATION_LEASE_MS + 1)).background;
        expect(f.calls.length).toBe(2);
        expect(db.row.status).toBe("Done");
    });

    test("malformed output on every attempt exhausts retries and ends Failed", async () => {
        const db = fakeStore();
        const f = fetchReturning(() => reply(completed("garbage")));
        for (let i = 0; i < EVALUATION_MAX_ATTEMPTS; i++) await (await poll(db, f.fetchImpl, i * (EVALUATION_LEASE_MS + 1))).background;
        expect(f.calls.length).toBe(EVALUATION_MAX_ATTEMPTS);
        expect(db.row.status).toBe("Failed");
        expect((await poll(db, f.fetchImpl, 10 * EVALUATION_LEASE_MS)).background).toBeUndefined();
        expect(f.calls.length).toBe(EVALUATION_MAX_ATTEMPTS);
    });

    test("a hanging OpenAI request is abandoned at the evaluation timeout", async () => {
        const db = fakeStore();
        const hang = (async (_u: string, init: RequestInit) => new Promise((_, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))) as unknown as typeof fetch;
        const t = Date.now();
        await (await poll(db, hang, 0, 50)).background;
        expect(Date.now() - t).toBeLessThan(1000);
        expect(db.row.status).toBe("Evaluating"); // lease expiry is the retry delay
    });
});
