import { describe, expect, test } from "bun:test";
import { createReadiness, DatabaseCheckError } from "./health";

const goodConfig = { interviewTokenSecret: true, openaiKey: true, allowedOrigins: true };

function readiness(over: Partial<Parameters<typeof createReadiness>[0]> = {}) {
    let calls = 0;
    let clock = 1_000_000;
    const r = createReadiness({
        checkDatabase: async () => void calls++,
        config: () => goodConfig,
        isDraining: () => false,
        now: () => clock,
        cacheMs: 5000,
        timeoutMs: 50,
        ...over,
    });
    return { r, calls: () => calls, advance: (ms: number) => (clock += ms) };
}

describe("readiness", () => {
    test("ready when the database is fine and config is complete", async () => {
        const { r } = readiness();
        expect(await r()).toEqual({ status: 200, body: { status: "ready", checks: { database: "ok", config: goodConfig } } });
    });

    test("database unreachable / schema outdated / timeout are distinct 503s", async () => {
        const cases: [() => Promise<void>, "unreachable" | "schema_outdated" | "timeout"][] = [
            [async () => { throw new DatabaseCheckError("unreachable"); }, "unreachable"],
            [async () => { throw new DatabaseCheckError("schema_outdated"); }, "schema_outdated"],
            [() => new Promise<void>(() => {}), "timeout"], // never answers
            [async () => { throw new Error("connect ECONNREFUSED postgresql://u:hunter2@h/db"); }, "unreachable"],
        ];
        for (const [check, expected] of cases) {
            const res = await readiness({ checkDatabase: check }).r();
            expect(res.status).toBe(503);
            expect(res.body.status).toBe("not_ready");
            expect(res.body.checks.database).toBe(expected);
        }
    });

    test("missing configuration makes the service not ready, per setting", async () => {
        for (const missing of ["interviewTokenSecret", "openaiKey", "allowedOrigins"] as const) {
            const res = await readiness({ config: () => ({ ...goodConfig, [missing]: false }) }).r();
            expect(res.status).toBe(503);
            expect(res.body.checks.config[missing]).toBe(false);
        }
    });

    test("the response contains only fixed words and booleans: no messages, URLs or secrets", async () => {
        const res = await readiness({ checkDatabase: async () => { throw new Error("password=hunter2 postgresql://u:p@h/db sk-abcdef1234567890"); } }).r();
        expect(JSON.stringify(res)).not.toMatch(/hunter2|postgresql|sk-|password|@/);
    });

    test("draining is reported immediately (503) and is never served from cache", async () => {
        let draining = false;
        const { r } = readiness({ isDraining: () => draining });
        expect((await r()).status).toBe(200);
        draining = true;
        const res = await r();
        expect(res).toMatchObject({ status: 503, body: { status: "draining" } });
    });

    test("probes are cached so a burst does not become a burst of database queries", async () => {
        const { r, calls, advance } = readiness();
        await Promise.all(Array.from({ length: 50 }, () => r()));
        expect(calls()).toBe(1);
        advance(4999);
        await r();
        expect(calls()).toBe(1);
        advance(2);
        await r();
        expect(calls()).toBe(2);
    });
});
