import { describe, expect, test } from "bun:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { deleteInterviewData, type DeletionStore } from "./interviewDeletion";
import { errorHandler } from "./errors";
import { issueToken, requireInterviewToken, TOKEN_TTL_MS } from "./token";

const SECRET = "d".repeat(40);
const A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

function fakes(opts: { failDelete?: boolean; live?: string[] } = {}) {
    const events: string[] = [];
    const db = new Map<string, number>([[A, 3], [B, 2]]); // interview id -> message count
    const store: DeletionStore = {
        async deleteInterview(id) {
            if (opts.failDelete) throw new Error("db down postgresql://u:hunter2@h/db");
            events.push(`db:${id}`);
            const messages = db.get(id);
            db.delete(id);
            return { interviews: messages === undefined ? 0 : 1, messages: messages ?? 0 };
        },
    };
    const logs: string[] = [];
    return {
        db, events, logs,
        deps: {
            store,
            endLiveSessions: (id: string) => (events.push(`end:${id}`), opts.live ?? []),
            hangup: async (callId: string) => void events.push(`hangup:${callId}`),
            log: { log: (...a: unknown[]) => void logs.push(a.join(" ")), error: (...a: unknown[]) => void logs.push(a.join(" ")) },
        },
    };
}

describe("deleteInterviewData", () => {
    test("deletes from the database first, then ends live sessions and hangs up their calls", async () => {
        const f = fakes({ live: ["rtc_1", "rtc_2"] });
        const r = await deleteInterviewData(A, f.deps);
        expect(r).toEqual({ interviews: 1, messages: 3 });
        expect(f.events.slice(0, 2)).toEqual([`db:${A}`, `end:${A}`]);
        await new Promise((r) => setTimeout(r, 5));
        expect(f.events).toEqual(expect.arrayContaining(["hangup:rtc_1", "hangup:rtc_2"]));
    });

    test("only the requested interview is touched", async () => {
        const f = fakes();
        await deleteInterviewData(A, f.deps);
        expect(f.db.has(A)).toBe(false);
        expect(f.db.get(B)).toBe(2);
    });

    test("repeating the deletion is safe: nothing left, no error", async () => {
        const f = fakes();
        await deleteInterviewData(A, f.deps);
        expect(await deleteInterviewData(A, f.deps)).toEqual({ interviews: 0, messages: 0 });
        expect(await deleteInterviewData("cccccccc-3333-4333-8333-cccccccccccc", f.deps)).toEqual({ interviews: 0, messages: 0 });
    });

    test("a failed delete propagates and does not end sessions or hang up calls", async () => {
        const f = fakes({ failDelete: true, live: ["rtc_1"] });
        await expect(deleteInterviewData(A, f.deps)).rejects.toThrow();
        expect(f.events).toEqual([]);
    });

    test("a failing hangup does not fail the deletion", async () => {
        const f = fakes({ live: ["rtc_1"] });
        f.deps.hangup = async () => { throw new Error("openai down"); };
        await expect(deleteInterviewData(A, f.deps)).resolves.toEqual({ interviews: 1, messages: 3 });
        await new Promise((r) => setTimeout(r, 5));
    });

    test("logs counts only", async () => {
        const f = fakes({ live: ["rtc_secret_call"] });
        await deleteInterviewData(A, f.deps);
        const logged = f.logs.join("\n");
        expect(logged).toContain("3 messages");
        expect(logged).not.toContain("rtc_secret_call");
    });
});

// The same middleware and handler composition the real route uses (index.ts).
function app(f: ReturnType<typeof fakes>) {
    const server = express();
    server.delete("/api/v1/interview/:interviewId", requireInterviewToken(() => SECRET), async (req, res) => {
        await deleteInterviewData(req.params.interviewId, f.deps);
        res.status(204).end();
    });
    server.use(errorHandler);
    const http = server.listen(0);
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    return { base, close: () => http.close(), del: (id: string, token?: string) => fetch(`${base}/api/v1/interview/${id}`, { method: "DELETE", headers: token ? { Authorization: `Bearer ${token}` } : {} }) };
}

describe("DELETE authorization (token model)", () => {
    test("missing, malformed, other-interview, expired and wrong-secret tokens cannot delete", async () => {
        const f = fakes();
        const s = app(f);
        const tokens = [undefined, "garbage", issueToken(B, SECRET), issueToken(A, SECRET, Date.now() - TOKEN_TTL_MS - 1000), issueToken(A, "e".repeat(40))];
        for (const t of tokens) expect((await s.del(A, t)).status).toBe(401);
        expect(f.events).toEqual([]);
        expect(f.db.get(A)).toBe(3);
        s.close();
    });

    test("a valid token deletes (204); repeating it is 204 again and reveals nothing", async () => {
        const f = fakes();
        const s = app(f);
        const token = issueToken(A, SECRET);
        expect((await s.del(A, token)).status).toBe(204);
        expect(f.db.has(A)).toBe(false);
        expect(f.db.get(B)).toBe(2); // the other interview is untouched
        const again = await s.del(A, token);
        expect(again.status).toBe(204);
        expect(await again.text()).toBe("");
        s.close();
    });

    test("a token for one interview can never delete another, even when that one exists", async () => {
        const f = fakes();
        const s = app(f);
        expect((await s.del(B, issueToken(A, SECRET))).status).toBe(401);
        expect(f.db.get(B)).toBe(2);
        s.close();
    });

    test("a database failure is a generic 500 with no internals", async () => {
        const f = fakes({ failDelete: true });
        const s = app(f);
        const r = await s.del(A, issueToken(A, SECRET));
        const text = await r.text();
        expect(r.status).toBe(500);
        expect(text).not.toMatch(/hunter2|postgresql|db down/);
        s.close();
    });
});
