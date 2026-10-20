import { ProviderError } from "./openai";
import { describeError } from "./logging";
import { SUPPORTED_CONSENT_VERSIONS } from "./consent";

export const SESSION_COOLDOWN_MS = 5_000; // blocks double-submits / parallel starts
export const MAX_SESSIONS_PER_INTERVIEW = 3; // room for a refresh or two, not unlimited
export const MAX_SDP_BYTES = 64 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SessionRow = {
    status: string;
    sessionCount: number;
    lastSessionAt: Date | null;
    consentedAt: Date | null;
    consentVersion: string | null;
};

export interface SessionStore {
    // One conditional UPDATE: interview is Pre/InProgress, has a recorded consent to a
    // supported notice version, is under the session cap and past the cooldown.
    // Returns false if any condition fails.
    claim(id: string, now: Date): Promise<boolean>;
    // Gives back a claimed slot (only used when OpenAI definitively rejected the call).
    release(id: string): Promise<void>;
    find(id: string): Promise<SessionRow | null>;
}

export type SessionResult =
    | { ok: true; sdp: string }
    | { ok: false; status: number; error: string; message: string; retryAfterSeconds?: number };

type Deps = {
    store: SessionStore;
    apiKeyConfigured: boolean;
    createCall: (sdp: string) => Promise<{ callId: string; answerSdp: string }>;
    hangup: (callId: string) => Promise<void>;
    // Resolves once the sideband socket is open and configured; rejects otherwise.
    startSideband: (callId: string) => Promise<void>;
    now?: () => Date;
    log?: Pick<Console, "error" | "warn">;
};

const fail = (status: number, error: string, message: string, retryAfterSeconds?: number): SessionResult => ({
    ok: false, status, error, message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
});

export async function createSession(
    interviewId: unknown,
    body: unknown,
    { store, apiKeyConfigured, createCall, hangup, startSideband, now = () => new Date(), log = console }: Deps,
): Promise<SessionResult> {
    if (typeof interviewId !== "string" || !UUID.test(interviewId)) {
        return fail(400, "invalid_interview_id", "Invalid interview id.");
    }
    if (typeof body !== "string") {
        return fail(415, "unsupported_media_type", "Send the SDP offer as application/sdp.");
    }
    if (Buffer.byteLength(body) > MAX_SDP_BYTES) {
        return fail(413, "payload_too_large", "SDP offer is too large.");
    }
    if (!body.trimStart().startsWith("v=0")) {
        return fail(400, "invalid_sdp", "Body is not a valid SDP offer.");
    }
    if (!apiKeyConfigured) {
        log.error("OPENAI_KEY is not configured");
        return fail(503, "not_configured", "Interview service is not available.");
    }

    const at = now();
    if (!(await store.claim(interviewId, at))) {
        const row = await store.find(interviewId);
        if (!row) return fail(404, "interview_not_found", "Interview not found.");
        if (row.status !== "Pre" && row.status !== "InProgress") {
            return fail(409, "interview_finished", "This interview has already ended.");
        }
        if (!row.consentedAt || !row.consentVersion || !SUPPORTED_CONSENT_VERSIONS.includes(row.consentVersion)) {
            return fail(403, "consent_required", "Consent is required before this interview can start.");
        }
        if (row.sessionCount >= MAX_SESSIONS_PER_INTERVIEW) {
            return fail(429, "session_limit", "Too many attempts to start this interview.");
        }
        const wait = row.lastSessionAt
            ? Math.max(1, Math.ceil((row.lastSessionAt.getTime() + SESSION_COOLDOWN_MS - at.getTime()) / 1000))
            : 1;
        return fail(429, "session_in_progress", "A session was just started. Please wait a moment.", wait);
    }

    let call: { callId: string; answerSdp: string };
    try {
        call = await createCall(body);
    } catch (err) {
        const e = err instanceof ProviderError ? err : new ProviderError("network");
        log.error(`OpenAI session creation failed for ${interviewId}: ${e.kind}${e.providerStatus ? ` ${e.providerStatus}` : ""}`);
        // A definitive rejection means no call exists, so don't burn the candidate's quota.
        if (e.kind === "rejected") await store.release(interviewId).catch(() => {});
        if (e.kind === "timeout") return fail(504, "provider_timeout", "The interview service timed out. Please try again.");
        if (e.kind === "rejected" && e.providerStatus === 429) {
            return fail(503, "provider_busy", "The interview service is busy. Please try again shortly.");
        }
        return fail(502, "provider_error", "The interview service is unavailable. Please try again.");
    }

    // The interviewer's instructions are delivered over the sideband socket, so a
    // call without one is a silent, unconfigured session: end it instead.
    startSideband(call.callId).catch((err) => {
        log.error(`Sideband failed for ${interviewId}, hanging up call: ${describeError(err)}`);
        hangup(call.callId).catch((e) =>
            log.error(`Hangup failed for ${interviewId}: ${e instanceof ProviderError ? e.kind : "unknown"}`),
        );
    });

    return { ok: true, sdp: call.answerSdp };
}

// Resolves when the socket opens; rejects (and closes it) on error, early close or timeout.
export function whenOpen(
    ws: { once(event: string, cb: (...args: any[]) => void): any; terminate(): void },
    timeoutMs: number,
): Promise<void> {
    return new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => settle(new Error("sideband open timeout")), timeoutMs);
        const settle = (err?: Error) => {
            if (done) return; // later close/error events must not tear down a working socket
            done = true;
            clearTimeout(timer);
            if (err) {
                try { ws.terminate(); } catch {}
                reject(err);
            } else resolve();
        };
        ws.once("open", () => settle());
        ws.once("error", (e: Error) => settle(new Error(`sideband error: ${e?.message ?? "unknown"}`)));
        ws.once("close", () => settle(new Error("sideband closed before open")));
    });
}
