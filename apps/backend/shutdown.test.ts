import { describe, expect, test } from "bun:test";
import { createShutdown } from "./shutdown";

function setup(over: Partial<Parameters<typeof createShutdown>[0]> = {}) {
    const events: string[] = [];
    const exits: number[] = [];
    const server = {
        close(cb?: () => void) { events.push("server.close"); setTimeout(() => cb?.(), 5); },
        closeIdleConnections() { events.push("closeIdle"); },
    };
    const s = createShutdown({
        server,
        endAllLiveSessions: () => (events.push("endSessions"), ["rtc_1", "rtc_2"]),
        hangup: async (id) => void events.push(`hangup:${id}`),
        pendingWork: () => [new Promise<void>((r) => setTimeout(() => (events.push("evaluation finished"), r()), 20))],
        disconnect: async () => void events.push("disconnect"),
        exit: (c) => void exits.push(c),
        timeoutMs: 6_000,
        log: { log() {}, warn() {}, error() {} },
        ...over,
    });
    return { s, events, exits };
}

describe("graceful shutdown", () => {
    test("stops accepting, ends live calls, waits for in-flight evaluations, then disconnects and exits 0", async () => {
        const { s, events, exits } = setup();
        expect(s.isDraining()).toBe(false);
        const p = s.shutdown("SIGTERM");
        expect(s.isDraining()).toBe(true); // readiness flips immediately, before any work finishes
        await p;
        expect(events.indexOf("server.close")).toBeLessThan(events.indexOf("endSessions"));
        expect(events).toEqual(expect.arrayContaining(["hangup:rtc_1", "hangup:rtc_2", "evaluation finished", "disconnect"]));
        expect(events.indexOf("evaluation finished")).toBeLessThan(events.indexOf("disconnect"));
        expect(exits).toEqual([0]);
    });

    test("repeated signals share one shutdown", async () => {
        const { s, events, exits } = setup();
        await Promise.all([s.shutdown("SIGTERM"), s.shutdown("SIGINT"), s.shutdown("SIGTERM")]);
        expect(events.filter((e) => e === "server.close").length).toBe(1);
        expect(exits).toEqual([0]);
    });

    test("a failing hangup or disconnect does not stop the shutdown", async () => {
        const { s, exits } = setup({ hangup: async () => { throw new Error("openai down"); }, disconnect: async () => { throw new Error("db gone"); } });
        await s.shutdown("SIGTERM");
        expect(exits).toEqual([0]);
    });

    test("an uncaught-exception shutdown exits non-zero", async () => {
        const { s, exits } = setup();
        await s.shutdown("uncaughtException", 1);
        expect(exits).toEqual([1]);
    });

    test("work that never finishes cannot block exit past the deadline", async () => {
        const { s, exits } = setup({ pendingWork: () => [new Promise(() => {})], timeoutMs: 1_200 });
        const t = Date.now();
        await s.shutdown("SIGTERM");
        expect(Date.now() - t).toBeLessThan(2_500);
        expect(exits.length).toBeGreaterThan(0);
    });
});
