import { createHash } from "node:crypto";

// The defaults are deliberately the models this application has always used. Changing a
// model is a configuration decision (OPENAI_REALTIME_MODEL / OPENAI_TRANSCRIPTION_MODEL),
// never a silent code change.
export const DEFAULT_REALTIME_MODEL = "gpt-realtime";
export const DEFAULT_TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";

export type RealtimeModels = { realtime: string; transcription: string };

// Thrown for a model setting that is present but unusable. The message names the variable,
// never its value (a pasted secret must not end up in logs).
export class ModelConfigError extends Error {}

// A model ID is a short token such as "gpt-realtime-2.1" or "gpt-4o-mini-transcribe-2025-12-15".
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

function resolveModelId(name: string, value: string | undefined, fallback: string): string {
    const trimmed = value?.trim();
    if (!trimmed) return fallback; // unset, empty or whitespace-only (hosts often set empty variables) -> default
    if (!MODEL_ID.test(trimmed)) {
        throw new ModelConfigError(`${name} is set but is not a valid model ID (letters, digits, ".", "_", ":", "-"; max 100 characters)`);
    }
    return trimmed;
}

export function loadRealtimeModels(env: Record<string, string | undefined> = process.env): RealtimeModels {
    return {
        realtime: resolveModelId("OPENAI_REALTIME_MODEL", env.OPENAI_REALTIME_MODEL, DEFAULT_REALTIME_MODEL),
        transcription: resolveModelId("OPENAI_TRANSCRIPTION_MODEL", env.OPENAI_TRANSCRIPTION_MODEL, DEFAULT_TRANSCRIPTION_MODEL),
    };
}

// gpt-realtime voice (marin), with candidate speech transcribed by OpenAI and delivered to
// the sideband socket (see transcript.ts). Only the two model IDs are configurable.
export function buildRealtimeSessionConfig(models: RealtimeModels) {
    return {
        type: "realtime",
        model: models.realtime,
        audio: {
            input: { transcription: { model: models.transcription } },
            output: { voice: "marin" },
        },
    };
}

// The configuration with the default models (what the application used before the models
// became configurable).
export const REALTIME_SESSION_CONFIG = buildRealtimeSessionConfig({
    realtime: DEFAULT_REALTIME_MODEL,
    transcription: DEFAULT_TRANSCRIPTION_MODEL,
});

export const OPENAI_CALL_TIMEOUT_MS = 15_000;
const CALLS_URL = "https://api.openai.com/v1/realtime/calls";

// kind: timeout / network = no answer (the call may or may not exist);
// rejected = OpenAI answered with a non-2xx status; malformed = 2xx but unusable.
export class ProviderError extends Error {
    constructor(
        public kind: "timeout" | "network" | "rejected" | "malformed",
        public providerStatus?: number,
    ) {
        super(`OpenAI ${kind}${providerStatus ? ` (${providerStatus})` : ""}`);
    }
}

type Options = { apiKey: string; fetchImpl?: typeof fetch; timeoutMs?: number; models?: RealtimeModels };

const isTimeout = (err: unknown) =>
    err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");

export async function createRealtimeCall(
    sdp: string,
    interviewId: string,
    { apiKey, fetchImpl = fetch, timeoutMs = OPENAI_CALL_TIMEOUT_MS, models = loadRealtimeModels() }: Options,
): Promise<{ callId: string; answerSdp: string }> {
    const form = new FormData();
    form.set("sdp", sdp);
    form.set("session", JSON.stringify(buildRealtimeSessionConfig(models)));

    let res: Response;
    let answerSdp: string;
    try {
        res = await fetchImpl(CALLS_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                // Stable, non-identifying id (not the raw interview id).
                "OpenAI-Safety-Identifier": createHash("sha256").update(interviewId).digest("hex"),
            },
            body: form,
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new ProviderError("rejected", res.status);
        answerSdp = await res.text();
    } catch (err) {
        if (err instanceof ProviderError) throw err;
        throw new ProviderError(isTimeout(err) ? "timeout" : "network");
    }

    // The call id ends up in a wss:// URL, so it must be a plain token.
    const callId = res.headers.get("Location")?.split("/").pop() ?? "";
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(callId) || !answerSdp.trimStart().startsWith("v=0")) {
        throw new ProviderError("malformed");
    }
    return { callId, answerSdp };
}

export async function hangupRealtimeCall(
    callId: string,
    { apiKey, fetchImpl = fetch, timeoutMs = OPENAI_CALL_TIMEOUT_MS }: Options,
): Promise<void> {
    const res = await fetchImpl(`${CALLS_URL}/${encodeURIComponent(callId)}/hangup`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new ProviderError("rejected", res.status);
}
