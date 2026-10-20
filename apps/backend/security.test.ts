import { afterAll, describe, expect, test } from "bun:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { applySecurity, createLimiters, loadSecurityConfig, type SecurityConfig } from "./security";

const servers: { close(): void }[] = [];
afterAll(() => servers.forEach((s) => s.close()));

// Builds a real Express app with the production middleware and a few probe routes.
function start(env: Record<string, string | undefined> = {}) {
    const config: SecurityConfig = loadSecurityConfig({ ...env });
    const app = express();
    applySecurity(app, config);
    const limit = createLimiters(config);
    app.post("/pre", limit.preInterviewPerIp, limit.interviewsGlobal, (req, res) => res.json({ ok: true, body: typeof req.body }));
    app.post("/session", limit.sessionPerIp, limit.sessionsGlobal, (_req, res) => res.json({ ok: true }));
    app.get("/read", limit.readPerIp, (_req, res) => res.json({ ok: true }));
    app.delete("/del", limit.deletePerIp, (_req, res) => res.status(204).end());
    const server = app.listen(0);
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = (path: string, init: RequestInit = {}) => fetch(base + path, { method: "POST", ...init });
    return { base, call };
}
const fromIp = (ip: string, extra: Record<string, string> = {}) => ({ headers: { "x-forwarded-for": ip, ...extra } });

describe("loadSecurityConfig", () => {
    test("defaults: dev allows only the local frontend; production allows no origins", () => {
        expect(loadSecurityConfig({}).allowedOrigins).toEqual(["http://localhost:3000", "http://127.0.0.1:3000"]);
        expect(loadSecurityConfig({ NODE_ENV: "production" }).allowedOrigins).toEqual([]);
    });
    test("ALLOWED_ORIGINS is parsed and trailing slashes dropped; bad numbers fall back", () => {
        const c = loadSecurityConfig({ ALLOWED_ORIGINS: " https://app.example.com/ , https://b.example ", RATE_LIMIT_SESSION_PER_IP_HOUR: "abc", RATE_LIMIT_READ_PER_IP_MINUTE: "-5", TRUST_PROXY: "1" });
        expect(c.allowedOrigins).toEqual(["https://app.example.com", "https://b.example"]);
        expect(c.limits.sessionPerIpHour).toBe(30);
        expect(c.limits.readPerIpMinute).toBe(120);
        expect(c.trustProxy).toBe(1);
    });
});

describe("response hardening", () => {
    test("API responses are no-store, nosniff and don't advertise Express", async () => {
        const { base } = start();
        const r = await fetch(base + "/read");
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect(r.headers.get("x-content-type-options")).toBe("nosniff");
        expect(r.headers.get("x-powered-by")).toBeNull();
    });
});

describe("CORS allowlist", () => {
    test("an allowed origin gets CORS headers; others get none", async () => {
        const { base } = start({ ALLOWED_ORIGINS: "https://app.example.com" });
        const ok = await fetch(base + "/read", { headers: { Origin: "https://app.example.com" } });
        expect(ok.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
        const bad = await fetch(base + "/read", { headers: { Origin: "https://evil.example" } });
        expect(bad.headers.get("access-control-allow-origin")).toBeNull();
        expect(bad.status).toBe(200); // the server still answers; the browser enforces CORS
    });

    test("preflight for the frontend allows Authorization; evil origin gets no allow headers", async () => {
        const { base } = start({ ALLOWED_ORIGINS: "https://app.example.com" });
        const pre = (origin: string) => fetch(base + "/session", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" } });
        const good = await pre("https://app.example.com");
        expect(good.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
        expect(good.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("authorization");
        const bad = await pre("https://evil.example");
        expect(bad.headers.get("access-control-allow-origin")).toBeNull();
        expect(bad.headers.get("access-control-allow-headers")).toBeNull();
    });

    test("never a wildcard; production with nothing configured allows no browser origin", async () => {
        const { base } = start({ NODE_ENV: "production" });
        const r = await fetch(base + "/read", { headers: { Origin: "http://localhost:3000" } });
        expect(r.headers.get("access-control-allow-origin")).toBeNull();
        const dev = start();
        const d = await fetch(dev.base + "/read", { headers: { Origin: "http://localhost:3000" } });
        expect(d.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
        expect(d.headers.get("access-control-allow-origin")).not.toBe("*");
    });
});

describe("deletion endpoint conventions", () => {
    test("DELETE is allowed by CORS preflight for the frontend origin only, and rate limited per IP", async () => {
        const { base, call } = start({ ALLOWED_ORIGINS: "https://app.example.com", RATE_LIMIT_DELETE_PER_IP_HOUR: "2" });
        const pre = (origin: string) => fetch(base + "/del", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "DELETE", "Access-Control-Request-Headers": "authorization" } });
        expect((await pre("https://app.example.com")).headers.get("access-control-allow-methods")).toContain("DELETE");
        expect((await pre("https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();
        expect((await call("/del", { method: "DELETE" })).status).toBe(204);
        expect((await call("/del", { method: "DELETE" })).status).toBe(204);
        const blocked = await call("/del", { method: "DELETE" });
        expect(blocked.status).toBe(429);
        expect(await blocked.json()).toMatchObject({ error: "rate_limited" });
    });
});

describe("body size limits", () => {
    test("oversized JSON (>16kb) and text (>64kb) bodies are rejected with 413", async () => {
        const { call } = start();
        const bigJson = await call("/pre", { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ github: "a".repeat(20_000) }) });
        expect(bigJson.status).toBe(413);
        const bigText = await call("/pre", { headers: { "Content-Type": "application/sdp" }, body: "v=0" + "a".repeat(70_000) });
        expect(bigText.status).toBe(413);
        const small = await call("/pre", { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ github: "https://github.com/x" }) });
        expect(small.status).toBe(200);
    });
});

describe("rate limits", () => {
    test("per-IP limit: blocked after the cap with a 429 body, Retry-After and RateLimit headers", async () => {
        const { call } = start({ RATE_LIMIT_PRE_INTERVIEW_PER_IP_HOUR: "3" });
        for (let i = 0; i < 3; i++) expect((await call("/pre")).status).toBe(200);
        const blocked = await call("/pre");
        expect(blocked.status).toBe(429);
        expect(await blocked.json()).toMatchObject({ error: "rate_limited" });
        expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
        expect(blocked.headers.get("ratelimit")).toBeTruthy();
    });

    test("behind a trusted proxy, each client IP has its own budget", async () => {
        const { call } = start({ TRUST_PROXY: "1", RATE_LIMIT_PRE_INTERVIEW_PER_IP_HOUR: "2" });
        for (let i = 0; i < 2; i++) expect((await call("/pre", fromIp("203.0.113.1"))).status).toBe(200);
        expect((await call("/pre", fromIp("203.0.113.1"))).status).toBe(429);
        expect((await call("/pre", fromIp("203.0.113.2"))).status).toBe(200); // different client unaffected
    });

    test("without TRUST_PROXY a spoofed X-Forwarded-For cannot dodge the limit", async () => {
        const { call } = start({ RATE_LIMIT_PRE_INTERVIEW_PER_IP_HOUR: "2" });
        const codes: number[] = [];
        for (const ip of ["1.1.1.1", "2.2.2.2", "3.3.3.3", "4.4.4.4"]) codes.push((await call("/pre", fromIp(ip))).status);
        expect(codes).toEqual([200, 200, 429, 429]);
    });

    test("global cap holds across many different IPs (spend ceiling)", async () => {
        const { call } = start({ TRUST_PROXY: "1", RATE_LIMIT_PRE_INTERVIEW_PER_IP_HOUR: "100", RATE_LIMIT_INTERVIEWS_GLOBAL_HOUR: "4" });
        const codes: number[] = [];
        for (let i = 1; i <= 6; i++) codes.push((await call("/pre", fromIp(`198.51.100.${i}`))).status);
        expect(codes).toEqual([200, 200, 200, 200, 429, 429]);
    });

    test("session and read limiters are independent of the interview-creation budget", async () => {
        const { call, base } = start({ RATE_LIMIT_PRE_INTERVIEW_PER_IP_HOUR: "1", RATE_LIMIT_SESSION_PER_IP_HOUR: "2", RATE_LIMIT_READ_PER_IP_MINUTE: "3" });
        expect((await call("/pre")).status).toBe(200);
        expect((await call("/pre")).status).toBe(429);
        expect((await call("/session")).status).toBe(200);
        expect((await call("/session")).status).toBe(200);
        expect((await call("/session")).status).toBe(429);
        for (let i = 0; i < 3; i++) expect((await fetch(base + "/read")).status).toBe(200);
        expect((await fetch(base + "/read")).status).toBe(429);
    });
});
