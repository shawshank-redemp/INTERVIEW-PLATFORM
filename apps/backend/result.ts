import { z } from "zod/v3";
import { zodToJsonSchema } from "zod-to-json-schema";

const outputSchema = z.object({
    score: z.number().int().min(0).max(10).describe("Overall score out of 10"),
    summary: z.string().describe("One concise sentence summarizing overall performance"),
    categories: z
        .object({
            technicalKnowledge: z.number().int().min(0).max(10),
            projectUnderstanding: z.number().int().min(0).max(10),
            problemSolving: z.number().int().min(0).max(10),
            communication: z.number().int().min(0).max(10),
            confidence: z.number().int().min(0).max(10),
        })
        .describe("Category scores out of 10"),
    strengths: z.array(z.string()).min(1).max(5).describe("Specific, concrete strengths observed"),
    areasForImprovement: z
        .array(z.string())
        .min(1)
        .max(5)
        .describe("Specific, actionable areas to improve"),
    learningRecommendations: z
        .array(z.string())
        .min(1)
        .max(6)
        .describe("Specific topics/technologies worth studying, based on gaps observed"),
    feedbackSections: z.object({
        technicalFeedback: z.string().describe("Paragraph on technical depth and accuracy"),
        communicationFeedback: z.string().describe("Paragraph on clarity and communication style"),
        overallVerdict: z.string().describe("Closing overall verdict paragraph"),
    }),
});

const RESULT_PROMPT = `
    You are an expert technical interviewer producing a structured post-interview evaluation report.

    Evaluate the candidate based only on the conversation transcript below. Do not fabricate
    details, projects, or technologies not present in the transcript.

    Return ONLY a JSON object with this exact shape:
    {
        "score": number (0-10, overall),
        "summary": string (one concise sentence summarizing performance),
        "categories": {
            "technicalKnowledge": number (0-10),
            "projectUnderstanding": number (0-10),
            "problemSolving": number (0-10),
            "communication": number (0-10),
            "confidence": number (0-10)
        },
        "strengths": string[] (1-5 specific, concrete strengths),
        "areasForImprovement": string[] (1-5 specific, actionable improvement areas),
        "learningRecommendations": string[] (1-6 specific topics/technologies worth studying, based on gaps observed),
        "feedbackSections": {
            "technicalFeedback": string (paragraph on technical depth and accuracy),
            "communicationFeedback": string (paragraph on clarity and communication),
            "overallVerdict": string (closing overall verdict)
        }
    }

    DO NOT RETURN ANY OTHER TEXT.

    TRANSCRIPT:
    {{USER_TRANSCRIPT}}
`

// An interview that never really happened (e.g. the candidate said "Hi" and left)
// must never reach the model — it has nothing to evaluate and will fabricate feedback.
const MIN_SUBSTANTIVE_USER_MESSAGES = 2;
const MIN_TOTAL_USER_CHARACTERS = 60;
const MIN_MESSAGE_LENGTH_TO_COUNT = 8;

export function hasSufficientInterviewData(
    messages: { type: "Assistant" | "User"; message: string }[],
): boolean {
    const userMessages = messages.filter(
        (m) => m.type === "User" && m.message.trim().length > 0,
    );
    const substantiveMessages = userMessages.filter(
        (m) => m.message.trim().length >= MIN_MESSAGE_LENGTH_TO_COUNT,
    );
    const totalCharacters = userMessages.reduce(
        (sum, m) => sum + m.message.trim().length,
        0,
    );

    return (
        substantiveMessages.length >= MIN_SUBSTANTIVE_USER_MESSAGES &&
        totalCharacters >= MIN_TOTAL_USER_CHARACTERS
    );
}

export function buildEvaluationPrompt(messages: {type: "Assistant" | "User", message: string, createdAt: Date}[]) {
    // Function replacer: transcript text may contain "$&"-style sequences that
    // String.replace would otherwise interpret.
    return RESULT_PROMPT.replace(`{{USER_TRANSCRIPT}}`, () => JSON.stringify(messages));
}

// ---- OpenAI evaluation (Responses API, structured output)

export const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
// Override with OPENAI_EVAL_MODEL. Chosen from OpenAI's models page as the
// "balance intelligence and cost" option; the transcript is only a few thousand tokens.
export const DEFAULT_EVAL_MODEL = "gpt-6.1-sol";
const MAX_OUTPUT_TOKENS = 8000;

// The same contract as before (outputSchema), expressed as a strict JSON schema.
// outputSchema stays the authority: every response is re-validated against it.
export const EVALUATION_JSON_SCHEMA = (() => {
    const { $schema, ...schema } = zodToJsonSchema(outputSchema as any, { target: "openAi" }) as Record<string, unknown>;
    return schema;
})();

// Carries only a category and, for HTTP failures, the status number: never provider
// text, response content, request content or credentials, because transcripts and
// evaluation output must not reach logs or clients.
export type EvaluationFailureKind = "not_configured" | "network" | "timeout" | "provider" | "refusal" | "incomplete" | "malformed";
export class EvaluationError extends Error {
    constructor(public kind: EvaluationFailureKind, public providerStatus?: number) {
        super(`OpenAI evaluation failed: ${kind}${providerStatus ? ` (${providerStatus})` : ""}`);
    }
}

type Deps = { fetchImpl?: typeof fetch; apiKey?: string; model?: string };

// Turns a Responses API payload into a validated evaluation, or throws EvaluationError.
export function parseEvaluationResponse(data: any) {
    if (data?.status === "incomplete") throw new EvaluationError("incomplete");
    if (data?.status && data.status !== "completed") throw new EvaluationError("provider");

    const parts: any[] = Array.isArray(data?.output)
        ? data.output.filter((item: any) => item?.type === "message").flatMap((item: any) => (Array.isArray(item.content) ? item.content : []))
        : [];
    if (parts.some((p) => p?.type === "refusal")) throw new EvaluationError("refusal");
    const text = parts.filter((p) => p?.type === "output_text" && typeof p.text === "string").map((p) => p.text).join("");
    if (!text) throw new EvaluationError("malformed");

    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch {
        throw new EvaluationError("malformed"); // the parse error message can quote the model output
    }
    const parsed = outputSchema.safeParse(json);
    if (!parsed.success) throw new EvaluationError("malformed"); // zod issues can quote values

    // Keep the { score, feedback } wire contract unchanged — index.ts and the DB's
    // existing `feedback` column don't change; everything beyond score is JSON-encoded
    // into that single string field so no schema migration is needed.
    const { score, ...structuredFeedback } = parsed.data;
    return { score, feedback: JSON.stringify(structuredFeedback) };
}

export async function calculateResult(
    messages: {type: "Assistant" | "User", message: string, createdAt: Date}[],
    signal?: AbortSignal,
    deps: Deps = {},
) {
    const apiKey = deps.apiKey ?? process.env.OPENAI_KEY;
    if (!apiKey) throw new EvaluationError("not_configured");

    let response: Response;
    try {
        response = await (deps.fetchImpl ?? fetch)(OPENAI_RESPONSES_URL, {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
                model: deps.model ?? process.env.OPENAI_EVAL_MODEL ?? DEFAULT_EVAL_MODEL,
                input: buildEvaluationPrompt(messages),
                // Explicit: don't ask OpenAI to keep this response as application state.
                store: false,
                max_output_tokens: MAX_OUTPUT_TOKENS,
                text: { format: { type: "json_schema", name: "interview_evaluation", strict: true, schema: EVALUATION_JSON_SCHEMA } },
            }),
            signal,
        });
    } catch (err) {
        const aborted = signal?.aborted || (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
        throw new EvaluationError(aborted ? "timeout" : "network");
    }
    if (!response.ok) throw new EvaluationError("provider", response.status);

    let data: unknown;
    try {
        data = await response.json();
    } catch (err) {
        const aborted = signal?.aborted || (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
        throw new EvaluationError(aborted ? "timeout" : "malformed");
    }
    return parseEvaluationResponse(data);
}
