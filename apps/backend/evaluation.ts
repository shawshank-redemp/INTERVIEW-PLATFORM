import { hasSufficientInterviewData } from "./result";
import { describeError } from "./logging";

// How long one evaluation attempt may run, and how long a claim is honoured before
// another poll may take over (the lease must outlive the timeout).
export const EVALUATION_TIMEOUT_MS = 60_000;
export const EVALUATION_LEASE_MS = 90_000;
export const EVALUATION_MAX_ATTEMPTS = 3;

type Message = { type: "Assistant" | "User"; message: string; createdAt: Date };

export type InterviewRecord = {
    id: string;
    status: "Pre" | "InProgress" | "Evaluating" | "Done" | "Failed";
    score: number;
    feedback: string | null;
    evaluationStartedAt: Date | null;
    evaluationAttempts: number;
    conversations: Message[];
};

// Every write is a single conditional statement, so concurrent requests can't
// both succeed. `token` is the claim's evaluationStartedAt: a worker whose lease
// was taken over can no longer complete or fail the interview.
export interface EvaluationStore {
    // Moves the interview to Evaluating only if it is evaluable and its attempt
    // counter still equals `observedAttempts` (compare-and-swap). Returns the token.
    claim(id: string, observedAttempts: number, now: Date): Promise<Date | null>;
    complete(id: string, token: Date, result: { score: number; feedback: string }): Promise<boolean>;
    fail(id: string, token: Date): Promise<boolean>;
    // Evaluating, attempts used up and lease expired (e.g. the process died mid-attempt).
    failIfExhausted(id: string, now: Date): Promise<boolean>;
    // Not enough transcript to evaluate: Done with no feedback.
    markIncomplete(id: string): Promise<void>;
}

export type ResultResponse = {
    score: number;
    feedback: string | null;
    transcript: { type: "Assistant" | "User"; content: string; createdAt: Date }[];
    status: "Pre" | "InProgress" | "Evaluating" | "Done" | "Incomplete" | "Failed";
};

type Deps = {
    store: EvaluationStore;
    evaluate: (messages: Message[], signal: AbortSignal) => Promise<{ score: number; feedback: string }>;
    now?: () => Date;
    timeoutMs?: number;
    log?: Pick<Console, "error">;
};

const leaseExpired = (startedAt: Date | null, now: Date) =>
    !startedAt || now.getTime() - startedAt.getTime() >= EVALUATION_LEASE_MS;

async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`Evaluation timed out after ${ms}ms`));
        }, ms);
    });
    try {
        return await Promise.race([run(controller.signal), timeout]);
    } finally {
        clearTimeout(timer);
    }
}

// Read-only view of an interview for GET /result. Never claims or starts anything:
// only POST /finish (finish.ts) may start an evaluation.
export function describeInterview(interview: InterviewRecord): ResultResponse {
    const transcript = interview.conversations.map((c) => ({
        type: c.type,
        content: c.message,
        createdAt: c.createdAt,
    }));
    switch (interview.status) {
        case "Done":
            return { score: interview.score, feedback: interview.feedback, transcript, status: interview.feedback ? "Done" : "Incomplete" };
        case "Failed":
            return { score: 0, feedback: null, transcript, status: "Failed" };
        default: // Pre / InProgress / Evaluating: nothing to report yet
            return { score: 0, feedback: null, transcript, status: interview.status };
    }
}

// Decides what POST /finish returns and, when this request wins the claim, starts
// the evaluation. The response never waits for the evaluation model; `background` is the
// in-flight evaluation (tests await it, the route ignores it).
export async function resolveResult(
    interview: InterviewRecord,
    deps: Deps,
): Promise<{ response: ResultResponse; background?: Promise<void> }> {
    const { store, evaluate, now = () => new Date(), timeoutMs = EVALUATION_TIMEOUT_MS, log = console } = deps;
    const transcript = interview.conversations.map((c) => ({
        type: c.type,
        content: c.message,
        createdAt: c.createdAt,
    }));
    const respond = (status: ResultResponse["status"], extra: Partial<ResultResponse> = {}) => ({
        response: { score: 0, feedback: null, transcript, status, ...extra },
    });

    if (interview.status === "Done") {
        return respond(interview.feedback ? "Done" : "Incomplete", {
            score: interview.score,
            feedback: interview.feedback,
        });
    }
    if (interview.status === "Failed") return respond("Failed");

    // Never ask the model to evaluate an interview that never really happened.
    if (!hasSufficientInterviewData(interview.conversations)) {
        await store.markIncomplete(interview.id);
        return respond("Incomplete");
    }

    const at = now();
    if (interview.status === "Evaluating" && !leaseExpired(interview.evaluationStartedAt, at)) {
        return respond("Evaluating"); // someone else's attempt is in flight
    }
    if (interview.evaluationAttempts >= EVALUATION_MAX_ATTEMPTS) {
        // Only reachable once the last attempt's lease has expired.
        if (interview.status === "Evaluating" && (await store.failIfExhausted(interview.id, at))) {
            return respond("Failed");
        }
        return respond(interview.status === "Evaluating" ? "Evaluating" : "Failed");
    }

    const token = await store.claim(interview.id, interview.evaluationAttempts, at);
    if (!token) return respond("Evaluating"); // lost the race to another request

    const attempt = interview.evaluationAttempts + 1;
    const background = (async () => {
        try {
            const result = await withTimeout((signal) => evaluate(interview.conversations, signal), timeoutMs);
            await store.complete(interview.id, token, result);
        } catch (err) {
            log.error(`Evaluation attempt ${attempt}/${EVALUATION_MAX_ATTEMPTS} failed for ${interview.id}: ${describeError(err)}`);
            // Otherwise leave the claim: the lease expiry is the retry delay.
            if (attempt >= EVALUATION_MAX_ATTEMPTS) {
                await store.fail(interview.id, token).catch((e) => log.error(`Failed to mark Failed: ${describeError(e)}`));
            }
        }
    })();
    return { ...respond("Evaluating"), background };
}
