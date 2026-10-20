// Runs the REAL Prisma/Postgres session claim. Skipped unless EVAL_TEST_DATABASE_URL
// is set, and refuses to run unless it points at a local throwaway_* database.
import { afterAll, describe, expect, test } from "bun:test";
import { createSession, MAX_SESSIONS_PER_INTERVIEW, SESSION_COOLDOWN_MS } from "./session";
import { CONSENT_VERSION } from "./consent";

const url = process.env.EVAL_TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

if (url) {
    const u = new URL(url);
    if (!["127.0.0.1", "localhost"].includes(u.hostname) || !u.pathname.startsWith("/throwaway_")) {
        throw new Error("Refusing to run: EVAL_TEST_DATABASE_URL must be a local throwaway_* database");
    }
    process.env.DATABASE_URL = url;
}
const { prisma } = url ? await import("./db") : ({} as any);
const { prismaSessionStore: store } = url ? await import("./sessionStore") : ({} as any);

const created: string[] = [];
const newInterview = async (data: Record<string, unknown> = {}) => {
    const iv = await prisma.interview.create({ data: { githubMetadata: [], status: "Pre", consentedAt: new Date(), consentVersion: CONSENT_VERSION, ...data } });
    created.push(iv.id);
    return iv.id as string;
};
const row = (id: string) => prisma.interview.findUniqueOrThrow({ where: { id } });
afterAll(async () => {
    if (!url) return;
    await prisma.interview.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
});

function session(id: string, at: Date, opts: { fail?: boolean } = {}) {
    const stats = { created: 0 };
    const result = createSession(id, "v=0\r\n", {
        store,
        apiKeyConfigured: true,
        now: () => at,
        log: { error() {}, warn() {} },
        createCall: async () => {
            stats.created++;
            if (opts.fail) { const { ProviderError } = await import("./openai"); throw new ProviderError("rejected", 500); }
            return { callId: "rtc_x", answerSdp: "v=0 answer" };
        },
        hangup: async () => {},
        startSideband: async () => {},
    });
    return { result, stats };
}

run("session claim against real PostgreSQL", () => {
    test("connected to the throwaway database", async () => {
        const [{ db }] = await prisma.$queryRaw`select current_database() as db`;
        expect(db).toBe("throwaway_eval_claim");
    });

    test("50 concurrent store.claim calls: exactly one wins", async () => {
        const id = await newInterview();
        const wins = await Promise.all(Array.from({ length: 50 }, () => store.claim(id, new Date())));
        expect(wins.filter(Boolean)).toHaveLength(1);
        expect(await row(id)).toMatchObject({ status: "InProgress", sessionCount: 1 });
    });

    test("30 simultaneous createSession calls create exactly one OpenAI call", async () => {
        const id = await newInterview();
        const at = new Date();
        const runs = Array.from({ length: 30 }, () => session(id, at));
        const results = await Promise.all(runs.map((r) => r.result));
        expect(results.filter((r) => r.ok)).toHaveLength(1);
        expect(runs.reduce((n, r) => n + r.stats.created, 0)).toBe(1);
        expect(results.filter((r) => !r.ok).every((r: any) => r.status === 429)).toBe(true);
    });

    test("after the cooldown a refresh is allowed, up to the cap, then 429", async () => {
        const id = await newInterview();
        const base = Date.now();
        const outcomes: string[] = [];
        for (let i = 0; i < MAX_SESSIONS_PER_INTERVIEW + 2; i++) {
            const r = await session(id, new Date(base + i * (SESSION_COOLDOWN_MS + 1))).result;
            outcomes.push(r.ok ? "ok" : r.error);
        }
        expect(outcomes).toEqual([...Array(MAX_SESSIONS_PER_INTERVIEW).fill("ok"), "session_limit", "session_limit"]);
        expect((await row(id)).sessionCount).toBe(MAX_SESSIONS_PER_INTERVIEW);
    });

    test("provider rejection releases the slot; concurrent releases never go negative", async () => {
        const id = await newInterview();
        const r = await session(id, new Date(), { fail: true }).result;
        expect(r).toMatchObject({ ok: false, status: 502 });
        expect((await row(id)).sessionCount).toBe(0);
        await Promise.all(Array.from({ length: 5 }, () => store.release(id)));
        expect((await row(id)).sessionCount).toBe(0);
    });

    test("consent is enforced by the real claim: none / unsupported version -> 403, no OpenAI call, no slot used", async () => {
        for (const data of [{ consentedAt: null, consentVersion: null }, { consentVersion: "1999-01-01.0" }, { consentedAt: null }]) {
            const id = await newInterview(data);
            const s = session(id, new Date());
            expect(await s.result).toMatchObject({ ok: false, status: 403, error: "consent_required" });
            expect(s.stats.created).toBe(0);
            expect(await row(id)).toMatchObject({ sessionCount: 0, status: "Pre" });
        }
    });

    test("nonexistent and finished interviews", async () => {
        const missing = await session("3f2b1c9e-8a47-4d6e-9b1f-2c5d7e8a9b01", new Date()).result;
        expect(missing).toMatchObject({ ok: false, status: 404 });
        for (const status of ["Done", "Evaluating", "Failed"]) {
            const id = await newInterview({ status });
            const s = session(id, new Date());
            expect(await s.result).toMatchObject({ ok: false, status: 409 });
            expect(s.stats.created).toBe(0);
            expect((await row(id)).sessionCount).toBe(0);
        }
    });
});
