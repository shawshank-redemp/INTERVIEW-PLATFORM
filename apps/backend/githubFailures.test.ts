import { afterAll, describe, expect, test } from "bun:test";
import axios from "axios";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
    classifyGithubError, githubTimeoutMs, GithubProfileNotFoundError, GithubUnavailableError, scrapeGitHub,
} from "./scraper/github";

const NOW = 1_800_000_000_000;
const axiosErr = (o: { code?: string; status?: number; headers?: Record<string, string> } = {}) =>
    Object.assign(new Error("Request failed: https://api.github.com/users/x/repos secret-body-text"), {
        isAxiosError: true, code: o.code,
        response: o.status ? { status: o.status, headers: o.headers ?? {}, data: { message: "SECRET upstream body" } } : undefined,
        config: { headers: { Authorization: "Bearer ghp_SECRETTOKEN" } },
    });
const classify = (e: unknown, signal?: AbortSignal) => classifyGithubError(e, signal, NOW) as GithubUnavailableError;

describe("classifyGithubError", () => {
    test("timeouts: axios timeout codes and an aborted deadline signal", () => {
        for (const code of ["ECONNABORTED", "ETIMEDOUT"]) expect(classify(axiosErr({ code })).kind).toBe("timeout");
        const aborted = AbortSignal.abort();
        expect(classify(new axios.CanceledError("canceled"), aborted).kind).toBe("timeout");
    });

    test("rate limiting: 429, and 403 with exhausted quota or Retry-After", () => {
        expect(classify(axiosErr({ status: 429 })).kind).toBe("rate_limited");
        expect(classify(axiosErr({ status: 403, headers: { "x-ratelimit-remaining": "0" } })).kind).toBe("rate_limited");
        expect(classify(axiosErr({ status: 403, headers: { "retry-after": "30" } })).kind).toBe("rate_limited");
    });

    test("Retry-After is used when reliable, capped, and absent when unknowable", () => {
        expect(classify(axiosErr({ status: 429, headers: { "retry-after": "42" } })).retryAfterSeconds).toBe(42);
        expect(classify(axiosErr({ status: 429, headers: { "retry-after": "999999" } })).retryAfterSeconds).toBe(3600);
        const reset = String(NOW / 1000 + 90);
        expect(classify(axiosErr({ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } })).retryAfterSeconds).toBe(90);
        expect(classify(axiosErr({ status: 429 })).retryAfterSeconds).toBeUndefined();
        expect(classify(axiosErr({ status: 429, headers: { "retry-after": "soon" } })).retryAfterSeconds).toBeUndefined();
        // a reset time in the past or a non-exhausted quota is not a reliable hint
        expect(classify(axiosErr({ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 - 5) } })).retryAfterSeconds).toBeUndefined();
        expect(classify(axiosErr({ status: 429, headers: { "x-ratelimit-reset": String(NOW / 1000 + 90) } })).retryAfterSeconds).toBeUndefined();
    });

    test("upstream 5xx and network failures are 'unavailable'; Retry-After honoured only on 503", () => {
        for (const status of [500, 502, 503, 504]) expect(classify(axiosErr({ status })).kind).toBe("unavailable");
        expect(classify(axiosErr({ status: 503, headers: { "retry-after": "20" } })).retryAfterSeconds).toBe(20);
        expect(classify(axiosErr({ status: 500, headers: { "retry-after": "20" } })).retryAfterSeconds).toBeUndefined();
        for (const code of ["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]) expect(classify(axiosErr({ code })).kind).toBe("unavailable");
        expect(classify(axiosErr({})).kind).toBe("unavailable");
    });

    test("GitHub refusing us (401 bad token, plain 403, 422) is bad_response, never forwarded", () => {
        for (const status of [401, 403, 422, 418]) expect(classify(axiosErr({ status })).kind).toBe("bad_response");
    });

    test("404 is not-found; non-upstream errors pass through unchanged for a 500", () => {
        expect(classifyGithubError(axiosErr({ status: 404 }), undefined, NOW)).toBeInstanceOf(GithubProfileNotFoundError);
        const own = new TypeError("bug");
        expect(classifyGithubError(own)).toBe(own);
    });

    test("the classified error carries no upstream text, URL, body or credentials", () => {
        for (const e of [axiosErr({ status: 500 }), axiosErr({ code: "ECONNABORTED" }), axiosErr({ status: 429, headers: { "retry-after": "5" } }), axiosErr({ status: 401 })]) {
            const out = classify(e);
            const text = JSON.stringify({ m: out.message, d: out.detail, k: out.kind, r: out.retryAfterSeconds, s: out.stack?.split("\n")[0] });
            expect(text).not.toMatch(/SECRET|ghp_|api\.github|Bearer|secret-body/);
        }
    });
});

describe("githubTimeoutMs", () => {
    test("default, parsing and clamping", () => {
        expect(githubTimeoutMs({})).toBe(8000);
        expect(githubTimeoutMs({ GITHUB_TIMEOUT_MS: "5000" })).toBe(5000);
        expect(githubTimeoutMs({ GITHUB_TIMEOUT_MS: "5" })).toBe(1000);
        expect(githubTimeoutMs({ GITHUB_TIMEOUT_MS: "999999" })).toBe(30000);
        expect(githubTimeoutMs({ GITHUB_TIMEOUT_MS: "abc" })).toBe(8000);
    });
});

// ---- real HTTP against a local fake "GitHub" (127.0.0.1; no live GitHub calls)

const servers: Server[] = [];
afterAll(() => servers.forEach((s) => { s.closeAllConnections?.(); s.close(); }));

function fakeGithub(handler: Parameters<typeof createServer>[1]) {
    const sockets = new Set<Socket>();
    const closed: number[] = [];
    const server = createServer(handler);
    server.on("connection", (s) => {
        sockets.add(s);
        s.on("close", () => { closed.push(Date.now()); sockets.delete(s); });
    });
    server.listen(0, "127.0.0.1");
    servers.push(server);
    return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sockets, closed };
}
const outcome = (p: Promise<unknown>) => p.then((v) => ({ ok: v }), (e) => ({ err: e as Error }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("scrapeGitHub against a local fake GitHub", () => {
    test("a server that never answers is cut off at the timeout and its connection is closed", async () => {
        const fake = fakeGithub(() => { /* accept the request, never respond */ });
        const t0 = Date.now();
        const r = await outcome(scrapeGitHub("octocat", { baseUrl: fake.baseUrl, timeoutMs: 300 }));
        const elapsed = Date.now() - t0;
        expect((r as { err: GithubUnavailableError }).err).toBeInstanceOf(GithubUnavailableError);
        expect((r as { err: GithubUnavailableError }).err.kind).toBe("timeout");
        expect(elapsed).toBeGreaterThanOrEqual(250);
        expect(elapsed).toBeLessThan(1500);
        await sleep(100);
        expect(fake.sockets.size).toBe(0); // the client destroyed the connection: nothing left hanging
    });

    test("a server that trickles bytes forever still hits the total deadline", async () => {
        let timer: ReturnType<typeof setInterval> | undefined;
        const fake = fakeGithub((_req, res) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.write("[");
            timer = setInterval(() => res.write(" "), 50); // never finishes
        });
        const t0 = Date.now();
        const r = await outcome(scrapeGitHub("octocat", { baseUrl: fake.baseUrl, timeoutMs: 400 }));
        clearInterval(timer);
        expect((r as { err: GithubUnavailableError }).err.kind).toBe("timeout");
        expect(Date.now() - t0).toBeLessThan(1500);
        await sleep(100);
        expect(fake.sockets.size).toBe(0);
    });

    test("429 with Retry-After -> rate_limited with that retry time; the body never surfaces", async () => {
        const fake = fakeGithub((_req, res) => {
            res.writeHead(429, { "Retry-After": "17" });
            res.end('{"message":"API rate limit exceeded SECRET"}');
        });
        const e = ((await outcome(scrapeGitHub("octocat", { baseUrl: fake.baseUrl }))) as { err: GithubUnavailableError }).err;
        expect(e).toMatchObject({ kind: "rate_limited", retryAfterSeconds: 17 });
        expect(JSON.stringify([e.message, e.detail])).not.toContain("SECRET");
    });

    test("403 with an exhausted quota and reset header -> rate_limited with a computed retry time", async () => {
        const reset = Math.floor(Date.now() / 1000) + 120;
        const fake = fakeGithub((_req, res) => {
            res.writeHead(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) });
            res.end("{}");
        });
        const e = ((await outcome(scrapeGitHub("octocat", { baseUrl: fake.baseUrl }))) as { err: GithubUnavailableError }).err;
        expect(e.kind).toBe("rate_limited");
        expect(e.retryAfterSeconds).toBeGreaterThan(100);
        expect(e.retryAfterSeconds).toBeLessThanOrEqual(121);
    });

    test("upstream 500 -> unavailable; 404 -> not found", async () => {
        const f500 = fakeGithub((_req, res) => { res.writeHead(500); res.end("boom SECRET"); });
        expect(((await outcome(scrapeGitHub("octocat", { baseUrl: f500.baseUrl }))) as { err: GithubUnavailableError }).err).toMatchObject({ kind: "unavailable", detail: "http_500" });
        const f404 = fakeGithub((_req, res) => { res.writeHead(404); res.end("{}"); });
        expect(((await outcome(scrapeGitHub("ghost", { baseUrl: f404.baseUrl }))) as { err: Error }).err).toBeInstanceOf(GithubProfileNotFoundError);
    });

    test("connection refused -> unavailable (no listener on the port)", async () => {
        const probe = createServer().listen(0, "127.0.0.1");
        const port = (probe.address() as AddressInfo).port;
        await new Promise((r) => probe.close(r));
        const e = ((await outcome(scrapeGitHub("octocat", { baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 2000 }))) as { err: GithubUnavailableError }).err;
        expect(e.kind).toBe("unavailable");
    });

    test("success maps repos; a 200 that is not an array is bad_response", async () => {
        const ok = fakeGithub((req, res) => {
            expect(req.url).toBe("/users/octocat/repos");
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify([{ name: "hello", description: "d", full_name: "octocat/hello", stargazers_count: 5, secret_field: "dropped" }]));
        });
        expect(await scrapeGitHub("octocat", { baseUrl: ok.baseUrl })).toEqual([{ name: "hello", description: "d", fullName: "octocat/hello", starCount: 5 }]);
        const odd = fakeGithub((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"message":"not a list"}'); });
        expect(((await outcome(scrapeGitHub("octocat", { baseUrl: odd.baseUrl }))) as { err: GithubUnavailableError }).err.kind).toBe("bad_response");
    });
});
