import { describe, expect, test } from "bun:test";
import { createRealtimeCall, hangupRealtimeCall, ProviderError, REALTIME_SESSION_CONFIG } from "./openai";

const SDP_ANSWER = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n";
const KEY = "sk-test-secret-key-123";
const fakeFetch = (fn: (url: string, init: RequestInit) => Promise<Response>) => fn as unknown as typeof fetch;
const okResponse = (location = "/v1/realtime/calls/rtc_abc123", body = SDP_ANSWER) =>
    new Response(body, { status: 201, headers: { Location: location } });
const kind = async (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as ProviderError).kind + ((e as ProviderError).providerStatus ?? ""));

describe("createRealtimeCall", () => {
    test("success returns call id and SDP; sends the unchanged voice + transcription session", async () => {
        let seen: { url: string; init: RequestInit } | undefined;
        const r = await createRealtimeCall("v=0 offer", "iv-1", {
            apiKey: KEY,
            fetchImpl: fakeFetch(async (url, init) => ((seen = { url, init }), okResponse())),
        });
        expect(r).toEqual({ callId: "rtc_abc123", answerSdp: SDP_ANSWER });
        expect(seen!.url).toBe("https://api.openai.com/v1/realtime/calls");
        const form = seen!.init.body as FormData;
        expect(JSON.parse(form.get("session") as string)).toEqual(REALTIME_SESSION_CONFIG);
        expect(REALTIME_SESSION_CONFIG.model).toBe("gpt-realtime");
        expect(REALTIME_SESSION_CONFIG.audio.output.voice).toBe("marin");
        expect(REALTIME_SESSION_CONFIG.audio.input.transcription.model).toBe("gpt-4o-mini-transcribe");
        const headers = seen!.init.headers as Record<string, string>;
        expect(headers["OpenAI-Safety-Identifier"]).toMatch(/^[0-9a-f]{64}$/); // hashed, not the raw id
        expect(headers["OpenAI-Safety-Identifier"]).not.toContain("iv-1");
    });

    test("non-2xx is 'rejected' with the status; the provider body is never surfaced", async () => {
        const f = fakeFetch(async () => new Response(`bad key ${KEY}`, { status: 401 }));
        expect(await kind(createRealtimeCall("v=0", "i", { apiKey: KEY, fetchImpl: f }))).toBe("rejected401");
        try { await createRealtimeCall("v=0", "i", { apiKey: KEY, fetchImpl: f }); } catch (e) {
            expect((e as Error).message).not.toContain(KEY);
        }
    });

    test("network failure and timeout are distinguished", async () => {
        const net = fakeFetch(async () => { throw new TypeError("fetch failed"); });
        expect(await kind(createRealtimeCall("v=0", "i", { apiKey: KEY, fetchImpl: net }))).toBe("network");
        const hang = fakeFetch((_u, init) => new Promise((_, rej) =>
            init.signal!.addEventListener("abort", () => rej(init.signal!.reason))));
        expect(await kind(createRealtimeCall("v=0", "i", { apiKey: KEY, fetchImpl: hang, timeoutMs: 20 }))).toBe("timeout");
    });

    test("malformed responses are rejected: missing/unsafe Location, empty or non-SDP body", async () => {
        const run = (res: Response) => kind(createRealtimeCall("v=0", "i", { apiKey: KEY, fetchImpl: fakeFetch(async () => res) }));
        expect(await run(new Response(SDP_ANSWER, { status: 201 }))).toBe("malformed");
        expect(await run(okResponse("/v1/realtime/calls/rtc_a?x=1&y=2"))).toBe("malformed");
        expect(await run(okResponse("/v1/realtime/calls/"))).toBe("malformed");
        expect(await run(okResponse(undefined, ""))).toBe("malformed");
        expect(await run(okResponse(undefined, '{"error":"x"}'))).toBe("malformed");
    });
});

describe("hangupRealtimeCall", () => {
    test("POSTs to the call's hangup endpoint with an encoded id; non-2xx throws", async () => {
        let url = "";
        await hangupRealtimeCall("rtc_1", { apiKey: KEY, fetchImpl: fakeFetch(async (u) => ((url = u), new Response(null, { status: 200 }))) });
        expect(url).toBe("https://api.openai.com/v1/realtime/calls/rtc_1/hangup");
        const bad = fakeFetch(async () => new Response(null, { status: 404 }));
        expect(await kind(hangupRealtimeCall("rtc_1", { apiKey: KEY, fetchImpl: bad }))).toBe("rejected404");
    });
});
