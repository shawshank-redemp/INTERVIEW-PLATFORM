import type { InterviewRecord, ResultResponse } from "./evaluation";

// How long to let in-flight Realtime events land after the candidate ends the
// interview: OpenAI delivers the last user transcription asynchronously, and the
// transcript must be complete before it is judged sufficient or sent to the evaluator.
export const FINISH_SETTLE_MS = 3_000;

type Deps = {
    load: (id: string) => Promise<InterviewRecord | null>;
    // Claims and starts the evaluation if allowed (evaluation.ts resolveResult).
    resolve: (interview: InterviewRecord) => Promise<{ response: ResultResponse }>;
    settleMs?: number;
    sleep?: (ms: number) => Promise<void>;
};

// Idempotent: callers may repeat it freely. Returns null if the interview doesn't exist.
export async function finishInterview(
    id: string,
    { load, resolve, settleMs = FINISH_SETTLE_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }: Deps,
): Promise<ResultResponse | null> {
    let interview = await load(id);
    if (!interview) return null;

    if (interview.status === "Pre" || interview.status === "InProgress") {
        await sleep(settleMs);
        interview = await load(id); // fresh transcript, including late transcriptions
        if (!interview) return null;
    }
    return (await resolve(interview)).response;
}
