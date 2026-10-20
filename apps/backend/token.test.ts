import { describe, expect, test } from "bun:test";
import { issueToken, requireInterviewToken, TOKEN_TTL_MS, verifyToken } from "./token";

const SECRET = "a".repeat(40);
const OTHER = "b".repeat(40);
const ID = "3f2b1c9e-8a47-4d6e-9b1f-2c5d7e8a9b01";
const ID2 = "3f2b1c9e-8a47-4d6e-9b1f-2c5d7e8a9b02";
const NOW = 1_800_000_000_000;

describe("tokens", () => {
    test("a freshly issued token verifies for its own interview only", () => {
        const t = issueToken(ID, SECRET, NOW);
        expect(verifyToken(t, ID, SECRET, NOW + 1000)).toBe(true);
        expect(verifyToken(t, ID2, SECRET, NOW + 1000)).toBe(false); // bound to the interview
    });

    test("wrong secret, tampered signature or tampered expiry are rejected", () => {
        const t = issueToken(ID, SECRET, NOW);
        const [v, exp, sig] = t.split(".") as [string, string, string];
        expect(verifyToken(t, ID, OTHER, NOW)).toBe(false);
        expect(verifyToken(`${v}.${exp}.${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`, ID, SECRET, NOW)).toBe(false);
        expect(verifyToken(`${v}.${Number(exp) + TOKEN_TTL_MS}.${sig}`, ID, SECRET, NOW)).toBe(false); // can't extend expiry
    });

    test("expiry is enforced", () => {
        const t = issueToken(ID, SECRET, NOW);
        expect(verifyToken(t, ID, SECRET, NOW + TOKEN_TTL_MS - 1)).toBe(true);
        expect(verifyToken(t, ID, SECRET, NOW + TOKEN_TTL_MS)).toBe(false);
    });

    test("malformed input never verifies and never throws", () => {
        for (const bad of [undefined, null, 42, {}, "", "v1", "v1.1.2.3", "v2.9999999999999.abc", "v1.-5.abc", "v1.abc.def", "v1.9999999999999.", "..", "v1.1e99.x"]) {
            expect(verifyToken(bad, ID, SECRET, NOW)).toBe(false);
        }
        expect(verifyToken(issueToken(ID, SECRET, NOW), undefined, SECRET, NOW)).toBe(false);
    });

    test("an unusable secret is refused for issuing and verifying", () => {
        expect(() => issueToken(ID, "short", NOW)).toThrow();
        const t = issueToken(ID, SECRET, NOW);
        expect(verifyToken(t, ID, "short", NOW)).toBe(false);
        expect(verifyToken(t, ID, undefined, NOW)).toBe(false);
    });
});

describe("requireInterviewToken middleware", () => {
    function run(secret: string | undefined, headers: Record<string, string>, id = ID) {
        const out: { status?: number; body?: any; headers: Record<string, string>; next: boolean } = { headers, next: false };
        const res: any = {
            status(c: number) { out.status = c; return res; },
            set(k: string, v: string) { out.headers[k] = v; return res; },
            json(b: unknown) { out.body = b; return res; },
        };
        requireInterviewToken(() => secret)({ headers, params: { interviewId: id } } as any, res, () => (out.next = true));
        return out;
    }
    const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

    test("valid token passes", () => {
        expect(run(SECRET, bearer(issueToken(ID, SECRET))).next).toBe(true);
    });

    test("missing, malformed, wrong-interview and expired tokens are 401 with no pass-through", () => {
        const cases = [
            {},
            { authorization: "" },
            { authorization: "Basic abc" },
            { authorization: "Bearer" },
            { authorization: "bearer x" },
            bearer("garbage"),
            bearer(issueToken(ID2, SECRET)), // another interview's token
            bearer(issueToken(ID, SECRET, Date.now() - TOKEN_TTL_MS - 1000)), // expired
            bearer(issueToken(ID, OTHER)), // other secret
        ];
        for (const h of cases) {
            const r = run(SECRET, h as Record<string, string>);
            expect(r.next).toBe(false);
            expect(r.status).toBe(401);
            expect(r.body.error).toBe("unauthorized");
            expect(r.headers["WWW-Authenticate"]).toBe("Bearer");
        }
    });

    test("fails closed (503) when the secret is missing or too short", () => {
        for (const secret of [undefined, "", "short"]) {
            const r = run(secret, bearer(issueToken(ID, SECRET)));
            expect(r.next).toBe(false);
            expect(r.status).toBe(503);
        }
    });

    test("responses never echo the token or secret", () => {
        const t = issueToken(ID, SECRET);
        const r = run(SECRET, bearer(t + "x"));
        expect(JSON.stringify(r.body)).not.toContain(t);
        expect(JSON.stringify(r.body)).not.toContain(SECRET);
    });
});
