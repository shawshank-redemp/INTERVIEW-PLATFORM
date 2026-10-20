import { afterAll, describe, expect, spyOn, test } from "bun:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { errorHandler, sendInternalError } from "./errors";
import { applySecurity, loadSecurityConfig } from "./security";

const SECRET_DETAIL = "FATAL password=hunter2 at postgresql://admin:hunter2@db.internal:5432/prod";

const servers: { close(): void }[] = [];
afterAll(() => servers.forEach((s) => s.close()));

function start() {
    const app = express();
    applySecurity(app, loadSecurityConfig({}));
    app.get("/sync-throw", () => { throw new Error(SECRET_DETAIL); });
    app.get("/async-throw", async () => { throw new Error(SECRET_DETAIL); });
    app.get("/non-error", async () => { throw { password: "hunter2" }; });
    app.get("/handled", (_req, res) => sendInternalError(res));
    app.get("/intentional-404", (_req, res) => res.status(404).json({ message: "Interview not found" }));
    app.post("/json", (req, res) => res.json({ ok: true, got: req.body }));
    app.use(errorHandler);
    const server = app.listen(0);
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const GENERIC = { error: "internal_error", message: "Something went wrong." };

describe("HTTP 500 responses are generic", () => {
    test("thrown errors (sync, async, non-Error) return the same generic body with no internals", async () => {
        const base = start();
        const spy = spyOn(console, "error").mockImplementation(() => {});
        for (const path of ["/sync-throw", "/async-throw", "/non-error", "/handled"]) {
            const r = await fetch(base + path);
            const text = await r.text();
            expect(r.status).toBe(500);
            expect(r.headers.get("content-type")).toContain("application/json");
            expect(JSON.parse(text)).toEqual(GENERIC);
            expect(text).not.toMatch(/hunter2|postgres|FATAL|password|stack|\.ts:\d+|node_modules|at \w+/i);
        }
        spy.mockRestore();
    });

    test("server-side log is sanitized: names the failure, never the secret", async () => {
        const base = start();
        const lines: string[] = [];
        const spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
        await fetch(base + "/async-throw");
        spy.mockRestore();
        const logged = lines.join("\n");
        expect(logged).toContain("Unhandled error in GET /async-throw");
        expect(logged).not.toMatch(/hunter2|postgresql:\/\/|admin:/);
    });

    test("intentional client errors are preserved untouched", async () => {
        const base = start();
        const r = await fetch(base + "/intentional-404");
        expect(r.status).toBe(404);
        expect(await r.json()).toEqual({ message: "Interview not found" });
    });
});

describe("body-parser failures are consistent JSON, not stack traces", () => {
    test("oversized body -> 413 JSON", async () => {
        const base = start();
        const r = await fetch(base + "/json", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ a: "x".repeat(20_000) }) });
        expect(r.status).toBe(413);
        expect(await r.json()).toEqual({ error: "payload_too_large", message: "Request body is too large." });
    });

    test("malformed JSON -> 400 JSON without parser internals", async () => {
        const base = start();
        const r = await fetch(base + "/json", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
        const text = await r.text();
        expect(r.status).toBe(400);
        expect(JSON.parse(text)).toEqual({ error: "invalid_json", message: "Request body is not valid JSON." });
        expect(text).not.toMatch(/SyntaxError|Unexpected token|position|at /);
    });
});
