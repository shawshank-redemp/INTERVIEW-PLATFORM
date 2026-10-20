import { describe, expect, spyOn, test } from "bun:test";
import axios from "axios";
import { preInterview } from "./preInterview";
import { CONSENT_VERSION } from "./consent";
import { GithubProfileNotFoundError, GithubUnavailableError, scrapeGitHub } from "./scraper/github";

const SECRET = "s".repeat(40);
const lines: string[] = [];
const log = { log: (...a: unknown[]) => void lines.push(a.join(" ")), error: (...a: unknown[]) => void lines.push(a.join(" ")) };

function run(body: unknown, over: Partial<Parameters<typeof preInterview>[1]> = {}) {
    lines.length = 0;
    const created: string[] = [];
    const consents: { version: string; at: Date }[] = [];
    const result = preInterview(body, {
        now: () => new Date("2026-02-03T04:05:06Z"),
        tokenSecret: SECRET,
        scrape: async () => [{ name: "r", fullName: "octocat/r", description: null, starCount: 1 }],
        createInterview: async (meta, consent) => (created.push(meta), consents.push(consent), { id: "11111111-2222-4333-8444-555555555555" }),
        issueToken: (id) => `token-for-${id}`,
        log,
        ...over,
    });
    return { result, created, consents };
}
const CONSENT = { version: CONSENT_VERSION, accepted: true };
const github = (u = "octocat") => ({ github: `https://github.com/${u}`, consent: CONSENT });
const failWith = (e: Error) => async () => { throw e; };

describe("preInterview: success and validation", () => {
    test("creates the interview and returns id + token; stores repos as JSON", async () => {
        const { result, created } = run(github());
        expect(await result).toEqual({ status: 200, body: { id: "11111111-2222-4333-8444-555555555555", token: "token-for-11111111-2222-4333-8444-555555555555" } });
        expect(JSON.parse(created[0]!)).toEqual([{ name: "r", fullName: "octocat/r", description: null, starCount: 1 }]);
        expect(lines.join("\n")).toContain("Interview created: 11111111-2222-4333-8444-555555555555 (1 repos)");
        expect(lines.join("\n")).not.toContain("octocat"); // no username / repo names in logs
    });

    test("the recorded consent is the accepted notice version and the time it was given", async () => {
        const { result, consents } = run(github());
        await result;
        expect(consents).toEqual([{ version: CONSENT_VERSION, at: new Date("2026-02-03T04:05:06Z") }]);
    });

    test("validation failures are 400 and never reach GitHub or the database", async () => {
        let touched = 0;
        const deps = { scrape: async () => (touched++, []), createInterview: async () => (touched++, { id: "x" }) };
        for (const body of [{}, { github: "" }, { github: "https://evil.com/x" }, github("a b"), github("-bad"), github("a".repeat(40)), { github: "x".repeat(301) }, null, "str"]) {
            expect((await run(body, deps).result).status).toBe(400);
        }
        expect(touched).toBe(0);
    });

    test("unknown profile is 404", async () => {
        const r = await run(github("ghost"), { scrape: failWith(new GithubProfileNotFoundError("x")) }).result;
        expect(r.status).toBe(404);
    });
});

describe("preInterview: server-enforced consent", () => {
    const bad: [string, unknown][] = [
        ["missing", undefined],
        ["null", null],
        ["not an object", "yes"],
        ["not accepted", { ...CONSENT, accepted: false }],
        ["truthy strings are not true", { ...CONSENT, accepted: "true" }],
        ["accepted flag missing", { version: CONSENT_VERSION }],
    ];
    for (const [name, consent] of bad) {
        test(`${name} -> 400 consent_required, and nothing is fetched or stored`, async () => {
            let touched = 0;
            const r = await run({ github: "https://github.com/octocat", consent }, {
                scrape: async () => (touched++, []), createInterview: async () => (touched++, { id: "x" }),
            }).result;
            expect(r).toMatchObject({ status: 400, body: { error: "consent_required" } });
            expect(touched).toBe(0);
        });
    }

    test("an unsupported notice version -> 400 consent_version_unsupported", async () => {
        for (const version of ["1999-01-01.0", "", undefined, 7]) {
            let touched = 0;
            const r = await run({ github: "https://github.com/octocat", consent: { ...CONSENT, version } }, { scrape: async () => (touched++, []) }).result;
            expect(r).toMatchObject({ status: 400, body: { error: "consent_version_unsupported" } });
            expect(touched).toBe(0);
        }
    });

    test("consent is checked before the GitHub username, so a bad URL without consent reports consent", async () => {
        const r = await run({ github: "not-github", consent: undefined }).result;
        expect(r.body.error).toBe("consent_required");
    });
});

describe("preInterview: GitHub failures map to our own safe statuses", () => {
    const cases: [string, GithubUnavailableError, number, string, number | undefined][] = [
        ["timeout", new GithubUnavailableError("timeout", "ECONNABORTED"), 504, "github_timeout", undefined],
        ["rate limited, with retry time", new GithubUnavailableError("rate_limited", "http_429", 42), 503, "github_rate_limited", 42],
        ["rate limited, no reliable time", new GithubUnavailableError("rate_limited", "http_403"), 503, "github_rate_limited", undefined],
        ["upstream 5xx", new GithubUnavailableError("unavailable", "http_502"), 503, "github_unavailable", undefined],
        ["network failure", new GithubUnavailableError("unavailable", "ECONNRESET"), 503, "github_unavailable", undefined],
        ["upstream 503 with Retry-After", new GithubUnavailableError("unavailable", "http_503", 20), 503, "github_unavailable", 20],
        ["GitHub rejected us", new GithubUnavailableError("bad_response", "http_401"), 502, "github_error", undefined],
    ];
    for (const [name, error, status, code, retry] of cases) {
        test(`${name} -> ${status} ${code}${retry ? ` + Retry-After ${retry}` : ""}`, async () => {
            const r = await run(github(), { scrape: failWith(error), createInterview: async () => { throw new Error("must not be reached"); } }).result;
            expect(r.status).toBe(status);
            expect(r.body.error).toBe(code);
            expect(r.retryAfterSeconds).toBe(retry);
            expect(r.body.token).toBeUndefined();
        });
    }

    test("a GitHub failure never creates an interview", async () => {
        const { result, created } = run(github(), { scrape: failWith(new GithubUnavailableError("timeout", "x")) });
        await result;
        expect(created).toEqual([]);
    });
});

describe("preInterview: no upstream or internal details reach the client or the logs", () => {
    const LEAKS = /SECRET|ghp_|Bearer|api\.github|hunter2|postgres|stack|\.ts:\d+/i;

    test("through the real scraper: an axios error carrying a body, URL and token", async () => {
        process.env.GITHUB_TOKEN = "ghp_SECRETTOKENSECRETTOKENSECRETTOKEN";
        const err = Object.assign(new Error("Request failed with status code 500 for https://api.github.com/users/octocat/repos"), {
            isAxiosError: true, response: { status: 500, headers: { "x-secret-header": "SECRET" }, data: "SECRET upstream body" },
            config: { headers: { Authorization: "Bearer ghp_SECRETTOKENSECRETTOKENSECRETTOKEN" } },
        });
        const get = spyOn(axios, "get").mockRejectedValue(err);
        const r = await run(github(), { scrape: (u) => scrapeGitHub(u) }).result;
        get.mockRestore();
        delete process.env.GITHUB_TOKEN;
        expect(r.status).toBe(503);
        expect(JSON.stringify(r)).not.toMatch(LEAKS);
        expect(lines.join("\n")).toContain("kind=unavailable detail=http_500");
        expect(lines.join("\n")).not.toMatch(LEAKS);
    });

    test("an unexpected internal failure is a generic 500 with a sanitized log", async () => {
        const { result } = run(github(), { createInterview: async () => { throw new Error("connect postgresql://admin:hunter2@db:5432/prod failed password=hunter2"); } });
        const r = await result;
        expect(r).toEqual({ status: 500, body: { error: "internal_error", message: "Something went wrong." } });
        expect(JSON.stringify(r)).not.toMatch(LEAKS);
        expect(lines.join("\n")).not.toMatch(LEAKS);
    });
});
