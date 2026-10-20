import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { ProviderError } from "./openai";
import { CONSENT_VERSION } from "./consent";
import {
    createSession, MAX_SESSIONS_PER_INTERVIEW, SESSION_COOLDOWN_MS, whenOpen,
    type SessionRow, type SessionStore,
} from "./session";

const ID = "3f2b1c9e-8a47-4d6e-9b1f-2c5d7e8a9b01";
const OFFER = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n";
const silent = { error() {}, warn() {} };
const t0 = new Date("2026-01-01T00:00:00Z");

function fakeStore(initial: Partial<SessionRow> | null = {}) {
    // Mirrors the predicates in sessionStore.ts; every method yields so callers interleave.
    const row: SessionRow | null = initial === null ? null : { status: "Pre", sessionCount: 0, lastSessionAt: null, consentedAt: t0, consentVersion: CONSENT_VERSION, ...initial };
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const store: SessionStore = {
        async claim(_id, now) {
            await tick();
            if (!row || (row.status !== "Pre" && row.status !== "InProgress")) return false;
            if (!row.consentedAt || row.consentVersion !== CONSENT_VERSION) return false; // mirrors sessionStore.ts
            if (row.sessionCount >= MAX_SESSIONS_PER_INTERVIEW) return false;
            if (row.lastSessionAt && row.lastSessionAt.getTime() >= now.getTime() - SESSION_COOLDOWN_MS) return false;
            Object.assign(row, { status: "InProgress", sessionCount: row.sessionCount + 1, lastSessionAt: now });
            return true;
        },
        async release() { await tick(); if (row && row.sessionCount > 0) row.sessionCount--; },
        async find() { await tick(); return row ? { ...row } : null; },
    };
    return { row, store };
}

function harness(opts: { store?: SessionStore; createCall?: any; startSideband?: any; hangup?: any; apiKeyConfigured?: boolean; nowMs?: number } = {}) {
    const calls = { create: 0, hangup: [] as string[], sideband: [] as string[] };
    const deps = {
        store: opts.store ?? fakeStore().store,
        apiKeyConfigured: opts.apiKeyConfigured ?? true,
        createCall: opts.createCall ?? (async () => { calls.create++; return { callId: "rtc_1", answerSdp: "v=0 answer" }; }),
        hangup: opts.hangup ?? (async (id: string) => { calls.hangup.push(id); }),
        startSideband: opts.startSideband ?? (async (id: string) => { calls.sideband.push(id); }),
        now: () => new Date(t0.getTime() + (opts.nowMs ?? 0)),
        log: silent,
    };
    return { calls, run: (...a: unknown[]) => createSession(a.length > 0 ? a[0] : ID, a.length > 1 ? a[1] : OFFER, deps) };
}
const flush = () => new Promise((r) => setTimeout(r, 5));

describe("createSession: input validation", () => {
    test("invalid interview ids are 400 and never touch the store or OpenAI", async () => {
        const h = harness();
        for (const bad of ["abc", "", "../../etc/passwd", "3f2b1c9e-8a47-4d6e-9b1f-2c5d7e8a9b0", ID + "x", undefined, 42]) {
            const r = await h.run(bad);
            expect(r).toMatchObject({ ok: false, status: 400, error: "invalid_interview_id" });
        }
        expect(h.calls.create).toBe(0);
    });

    test("body must be a string SDP offer under the size cap", async () => {
        const h = harness();
        expect(await h.run(ID, {})).toMatchObject({ status: 415 });
        expect(await h.run(ID, undefined)).toMatchObject({ status: 415 });
        expect(await h.run(ID, "hello")).toMatchObject({ status: 400, error: "invalid_sdp" });
        expect(await h.run(ID, "v=0" + "a".repeat(70_000))).toMatchObject({ status: 413 });
        expect(h.calls.create).toBe(0);
    });

    test("missing API key is a 503 without calling OpenAI", async () => {
        const h = harness({ apiKeyConfigured: false });
        expect(await h.run()).toMatchObject({ status: 503, error: "not_configured" });
        expect(h.calls.create).toBe(0);
    });
});

describe("createSession: interview state and duplicates", () => {
    test("nonexistent interview is 404 and OpenAI is never called", async () => {
        const h = harness({ store: fakeStore(null).store });
        expect(await h.run()).toMatchObject({ status: 404, error: "interview_not_found" });
        expect(h.calls.create).toBe(0);
    });

    test("finished interviews (Done / Evaluating / Failed) are 409", async () => {
        for (const status of ["Done", "Evaluating", "Failed"]) {
            const h = harness({ store: fakeStore({ status }).store });
            expect(await h.run()).toMatchObject({ status: 409, error: "interview_finished" });
            expect(h.calls.create).toBe(0);
        }
    });

    test("no recorded consent, or consent to an unsupported notice version, is 403 and never reaches OpenAI", async () => {
        for (const consent of [
            { consentedAt: null, consentVersion: null },          // interview created before consent existed
            { consentedAt: t0, consentVersion: null },
            { consentedAt: null, consentVersion: CONSENT_VERSION },
            { consentedAt: t0, consentVersion: "1999-01-01.0" },  // a notice version we no longer accept
        ]) {
            const f = fakeStore(consent);
            const h = harness({ store: f.store });
            expect(await h.run()).toMatchObject({ ok: false, status: 403, error: "consent_required" });
            expect(h.calls.create).toBe(0);
            expect(f.row!.sessionCount).toBe(0);
        }
    });

    test("an unconsented interview that is already finished reports 409, not 403", async () => {
        const h = harness({ store: fakeStore({ status: "Done", consentedAt: null, consentVersion: null }).store });
        expect(await h.run()).toMatchObject({ status: 409 });
    });

    test("success: SDP returned, interview marked InProgress, sideband started with the call id", async () => {
        const f = fakeStore();
        const h = harness({ store: f.store });
        expect(await h.run()).toEqual({ ok: true, sdp: "v=0 answer" });
        await flush();
        expect(f.row).toMatchObject({ status: "InProgress", sessionCount: 1 });
        expect(h.calls.sideband).toEqual(["rtc_1"]);
        expect(h.calls.hangup).toEqual([]);
    });

    test("20 simultaneous requests for one interview create exactly one OpenAI session", async () => {
        const f = fakeStore();
        const h = harness({ store: f.store });
        const rs = await Promise.all(Array.from({ length: 20 }, () => h.run()));
        expect(rs.filter((r) => r.ok)).toHaveLength(1);
        expect(rs.filter((r) => !r.ok && r.status === 429 && r.error === "session_in_progress")).toHaveLength(19);
        expect(h.calls.create).toBe(1);
        const limited = rs.find((r) => !r.ok) as any;
        expect(limited.retryAfterSeconds).toBeGreaterThan(0);
    });

    test("refresh after the cooldown is allowed, up to the session cap, then 429 session_limit", async () => {
        const f = fakeStore();
        const results: string[] = [];
        for (let i = 0; i < MAX_SESSIONS_PER_INTERVIEW + 2; i++) {
            const h = harness({ store: f.store, nowMs: i * (SESSION_COOLDOWN_MS + 1) });
            const r = await h.run();
            results.push(r.ok ? "ok" : r.error);
        }
        expect(results).toEqual([...Array(MAX_SESSIONS_PER_INTERVIEW).fill("ok"), "session_limit", "session_limit"]);
    });
});

describe("createSession: provider failures", () => {
    const failing = (e: ProviderError) => async () => { throw e; };

    test("timeout -> 504; no refund (the call may exist)", async () => {
        const f = fakeStore();
        const h = harness({ store: f.store, createCall: failing(new ProviderError("timeout")) });
        expect(await h.run()).toMatchObject({ ok: false, status: 504, error: "provider_timeout" });
        expect(f.row!.sessionCount).toBe(1);
    });

    test("network error and malformed response -> 502; no refund", async () => {
        for (const kind of ["network", "malformed"] as const) {
            const f = fakeStore();
            const h = harness({ store: f.store, createCall: failing(new ProviderError(kind)) });
            expect(await h.run()).toMatchObject({ status: 502, error: "provider_error" });
            expect(f.row!.sessionCount).toBe(1);
        }
    });

    test("OpenAI rejection -> 502 (429 -> 503) and the session slot is refunded", async () => {
        const f = fakeStore();
        const h = harness({ store: f.store, createCall: failing(new ProviderError("rejected", 401)) });
        expect(await h.run()).toMatchObject({ status: 502 });
        expect(f.row!.sessionCount).toBe(0);
        const h2 = harness({ store: f.store, nowMs: 60_000, createCall: failing(new ProviderError("rejected", 429)) });
        expect(await h2.run()).toMatchObject({ status: 503, error: "provider_busy" });
        expect(f.row!.sessionCount).toBe(0);
    });

    test("error responses never contain provider details or secrets", async () => {
        const h = harness({ createCall: failing(new ProviderError("rejected", 401)) });
        const r = await h.run();
        expect(JSON.stringify(r)).not.toMatch(/sk-|Bearer|401|api\.openai/);
    });
});

describe("createSession: sideband failure", () => {
    test("sideband rejection hangs up the OpenAI call (no silent stuck session)", async () => {
        const h = harness({ startSideband: async () => { throw new Error("sideband open timeout"); } });
        expect(await h.run()).toMatchObject({ ok: true }); // SDP already on its way to the browser
        await flush();
        expect(h.calls.hangup).toEqual(["rtc_1"]);
    });

    test("a failing hangup is swallowed, not thrown", async () => {
        let attempted = 0;
        const h = harness({
            startSideband: async () => { throw new Error("x"); },
            hangup: async () => { attempted++; throw new ProviderError("rejected", 500); },
        });
        expect(await h.run()).toMatchObject({ ok: true });
        await flush();
        expect(attempted).toBe(1); // reached the hangup, and nothing blew up
    });
});

describe("whenOpen", () => {
    const sock = () => Object.assign(new EventEmitter(), { terminated: false, terminate() { this.terminated = true; } });

    test("resolves on open", async () => {
        const ws = sock();
        const p = whenOpen(ws, 1000);
        ws.emit("open");
        await expect(p).resolves.toBeUndefined();
        expect(ws.terminated).toBe(false);
    });

    test("rejects and terminates on error, early close, and timeout", async () => {
        const a = sock(); const pa = whenOpen(a, 1000); a.emit("error", new Error("401"));
        await expect(pa).rejects.toThrow("sideband error");
        expect(a.terminated).toBe(true);

        const b = sock(); const pb = whenOpen(b, 1000); b.emit("close");
        await expect(pb).rejects.toThrow("closed before open");

        const c = sock();
        await expect(whenOpen(c, 20)).rejects.toThrow("timeout");
        expect(c.terminated).toBe(true);
    });

    test("errors after a successful open do not tear the socket down", async () => {
        const ws = sock();
        const p = whenOpen(ws, 1000);
        ws.emit("open");
        await p;
        ws.emit("error", new Error("late"));
        ws.emit("close");
        expect(ws.terminated).toBe(false);
    });
});
