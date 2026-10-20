import { describe, expect, test } from "bun:test";
import {
    buildRealtimeSessionConfig, createRealtimeCall, DEFAULT_REALTIME_MODEL, DEFAULT_TRANSCRIPTION_MODEL,
    loadRealtimeModels, ModelConfigError, REALTIME_SESSION_CONFIG,
} from "./openai";

const SDP_ANSWER = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n";

describe("defaults are exactly the models in use before this setting existed", () => {
    test("pinned literals: a silent switch would fail here", () => {
        expect(DEFAULT_REALTIME_MODEL).toBe("gpt-realtime");
        expect(DEFAULT_TRANSCRIPTION_MODEL).toBe("gpt-4o-mini-transcribe");
    });

    test("nothing set -> defaults", () => {
        expect(loadRealtimeModels({})).toEqual({ realtime: "gpt-realtime", transcription: "gpt-4o-mini-transcribe" });
    });

    test("unset, empty and whitespace-only values all mean 'use the default'", () => {
        for (const value of [undefined, "", "   ", "\t\n"]) {
            expect(loadRealtimeModels({ OPENAI_REALTIME_MODEL: value, OPENAI_TRANSCRIPTION_MODEL: value })).toEqual({
                realtime: "gpt-realtime", transcription: "gpt-4o-mini-transcribe",
            });
        }
    });

    test("the exported default session config is byte-for-byte the previous hard-coded one", () => {
        expect(REALTIME_SESSION_CONFIG).toEqual({
            type: "realtime",
            model: "gpt-realtime",
            audio: { input: { transcription: { model: "gpt-4o-mini-transcribe" } }, output: { voice: "marin" } },
        });
        expect(buildRealtimeSessionConfig(loadRealtimeModels({}))).toEqual(REALTIME_SESSION_CONFIG);
    });
});

describe("explicit overrides", () => {
    test("each variable overrides only its own model", () => {
        expect(loadRealtimeModels({ OPENAI_REALTIME_MODEL: "gpt-realtime-2.1" })).toEqual({ realtime: "gpt-realtime-2.1", transcription: "gpt-4o-mini-transcribe" });
        expect(loadRealtimeModels({ OPENAI_TRANSCRIPTION_MODEL: "gpt-transcribe" })).toEqual({ realtime: "gpt-realtime", transcription: "gpt-transcribe" });
        expect(loadRealtimeModels({ OPENAI_REALTIME_MODEL: "gpt-realtime-2.1", OPENAI_TRANSCRIPTION_MODEL: "gpt-live-transcribe" }))
            .toEqual({ realtime: "gpt-realtime-2.1", transcription: "gpt-live-transcribe" });
    });

    test("surrounding whitespace is trimmed; dotted, dated and colon-qualified IDs are accepted", () => {
        for (const id of ["gpt-realtime-2.1", "gpt-realtime-2025-08-28", "gpt-4o-mini-transcribe-2025-12-15", "ft:gpt-realtime:acme:abc123", "model_v2"]) {
            expect(loadRealtimeModels({ OPENAI_REALTIME_MODEL: `  ${id}\n` }).realtime).toBe(id);
        }
    });

    test("only the two model IDs change in the session: structure, type and voice are untouched", () => {
        const custom = buildRealtimeSessionConfig({ realtime: "custom-rt", transcription: "custom-stt" });
        expect(custom).toEqual({
            type: "realtime",
            model: "custom-rt",
            audio: { input: { transcription: { model: "custom-stt" } }, output: { voice: "marin" } },
        });
    });
});

describe("invalid configuration fails loudly without echoing the value", () => {
    const bad = ["has space", "with\nnewline", "-leading-dash", ".leading-dot", "quo\"te", "semi;colon", "a/b", "../x", "x".repeat(101), "sk-proj-abc def", "ünicode", "<script>", "${HOME}"];

    for (const value of bad) {
        test(`rejects ${JSON.stringify(value.length > 30 ? value.slice(0, 12) + "…" : value)}`, () => {
            for (const name of ["OPENAI_REALTIME_MODEL", "OPENAI_TRANSCRIPTION_MODEL"]) {
                let error: unknown;
                try { loadRealtimeModels({ [name]: value }); } catch (e) { error = e; }
                expect(error).toBeInstanceOf(ModelConfigError);
                const message = (error as Error).message;
                expect(message).toContain(name); // names the variable
                expect(message.includes(value.trim()) && value.trim().length > 0).toBe(false); // never the value
            }
        });
    }

    test("a secret pasted into the wrong variable is not leaked by the error", () => {
        const secret = "sk-proj-THIS-IS-A-SECRET key with spaces";
        try { loadRealtimeModels({ OPENAI_REALTIME_MODEL: secret }); } catch (e) {
            expect((e as Error).message).not.toContain("SECRET");
            expect((e as Error).message).not.toContain("sk-proj");
        }
    });

    test("the other variable is not affected by one invalid value being unset", () => {
        expect(() => loadRealtimeModels({ OPENAI_TRANSCRIPTION_MODEL: "ok-model", OPENAI_REALTIME_MODEL: "" })).not.toThrow();
    });
});

describe("applied consistently to the real call", () => {
    const send = async (options: Parameters<typeof createRealtimeCall>[2]) => {
        let sent: FormData | undefined;
        const fetchImpl = (async (_u: string, init: RequestInit) => {
            sent = init.body as FormData;
            return new Response(SDP_ANSWER, { status: 201, headers: { Location: "/v1/realtime/calls/rtc_abc" } });
        }) as unknown as typeof fetch;
        await createRealtimeCall("v=0 offer", "iv-1", { ...options, fetchImpl });
        return JSON.parse(sent!.get("session") as string);
    };

    test("no models passed -> read from the environment at call time, defaulting when unset", async () => {
        const saved = { rt: process.env.OPENAI_REALTIME_MODEL, st: process.env.OPENAI_TRANSCRIPTION_MODEL };
        try {
            delete process.env.OPENAI_REALTIME_MODEL;
            delete process.env.OPENAI_TRANSCRIPTION_MODEL;
            expect(await send({ apiKey: "k" })).toEqual(REALTIME_SESSION_CONFIG);

            process.env.OPENAI_REALTIME_MODEL = "env-rt";
            process.env.OPENAI_TRANSCRIPTION_MODEL = "env-stt";
            const s = await send({ apiKey: "k" });
            expect(s.model).toBe("env-rt");
            expect(s.audio.input.transcription.model).toBe("env-stt");
            expect(s.audio.output.voice).toBe("marin");
        } finally {
            saved.rt === undefined ? delete process.env.OPENAI_REALTIME_MODEL : (process.env.OPENAI_REALTIME_MODEL = saved.rt);
            saved.st === undefined ? delete process.env.OPENAI_TRANSCRIPTION_MODEL : (process.env.OPENAI_TRANSCRIPTION_MODEL = saved.st);
        }
    });

    test("explicitly passed models (the server passes the ones it resolved at startup) win", async () => {
        const s = await send({ apiKey: "k", models: { realtime: "startup-rt", transcription: "startup-stt" } });
        expect(s).toMatchObject({ type: "realtime", model: "startup-rt", audio: { input: { transcription: { model: "startup-stt" } } } });
    });

    test("no other part of the request changes: same endpoint, SDP part and headers", async () => {
        let captured: { url: string; init: RequestInit } | undefined;
        const fetchImpl = (async (url: string, init: RequestInit) => (captured = { url, init }, new Response(SDP_ANSWER, { status: 201, headers: { Location: "/v1/realtime/calls/rtc_abc" } }))) as unknown as typeof fetch;
        await createRealtimeCall("v=0 offer", "iv-1", { apiKey: "k", fetchImpl, models: { realtime: "x", transcription: "y" } });
        expect(captured!.url).toBe("https://api.openai.com/v1/realtime/calls");
        expect((captured!.init.body as FormData).get("sdp")).toBe("v=0 offer");
        expect((captured!.init.headers as Record<string, string>).Authorization).toBe("Bearer k");
    });
});
