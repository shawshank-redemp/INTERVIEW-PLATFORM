import { describe, expect, test } from "bun:test";
import { checkConsent, CONSENT_VERSION, SUPPORTED_CONSENT_VERSIONS } from "./consent";
import { RETENTION_DAYS } from "./retention";
// The frontend's notice is plain data (no DOM), so the backend suite can check it directly.
import * as notice from "../frontend/src/lib/consentNotice";

const ok = { version: CONSENT_VERSION, accepted: true };

describe("checkConsent", () => {
    test("accepts the current version with explicit acceptance", () => {
        expect(checkConsent(ok)).toEqual({ ok: true, version: CONSENT_VERSION });
    });
    test("rejects anything short of an explicit true", () => {
        for (const bad of [undefined, null, 0, "x", [], {}, { ...ok, accepted: false }, { ...ok, accepted: 1 }]) {
            expect(checkConsent(bad)).toMatchObject({ ok: false, error: "consent_required" });
        }
    });
    test("rejects unsupported versions", () => {
        for (const version of ["", "0", "2020-01-01.1", CONSENT_VERSION + "x", null, 3]) {
            expect(checkConsent({ ...ok, version })).toMatchObject({ ok: false, error: "consent_version_unsupported" });
        }
    });
    test("only the current version is supported", () => {
        expect(SUPPORTED_CONSENT_VERSIONS).toEqual([CONSENT_VERSION]);
    });
});

describe("the notice users see matches what the server enforces", () => {
    const text = notice.CONSENT_POINTS.map((p) => `${p.title}. ${p.text}`).join("\n") + "\n" + notice.CONSENT_CHECKBOX_LABEL;

    test("the frontend sends the version the backend accepts", () => {
        expect(notice.CONSENT_VERSION).toBe(CONSENT_VERSION);
        expect(checkConsent(notice.consentPayload())).toEqual({ ok: true, version: CONSENT_VERSION });
    });

    test("the stated retention period is the enforced one", () => {
        expect(notice.RETENTION_DAYS).toBe(RETENTION_DAYS);
        expect(text).toContain(`${RETENTION_DAYS} days`);
    });

    test("the notice makes every disclosure the implementation requires", () => {
        const required: [string, RegExp][] = [
            ["live audio is sent to OpenAI", /voice is sent live to OpenAI/],
            ["OpenAI transcribes", /transcribes what you say/],
            ["the application does not record or store audio", /does not record or store audio/],
            ["written transcript is stored in our database", /store the written transcript[\s\S]*in our database/],
            ["score and feedback are stored", /score and your feedback/],
            ["transcript is sent to OpenAI for evaluation", /transcript is sent to OpenAI again to produce your evaluation/],
            ["can delete earlier from the results page", /delete them earlier from your results page/],
            ["provider logs and backups follow separate retention", /provider logs, and backups of our database, follow their own retention/],
            ["deleting here does not remove them", /Deleting your data here does not remove them/],
            ["GitHub details shared with OpenAI", /names and descriptions with OpenAI/],
            ["profile ownership is not verified", /cannot verify that you own that profile/],
            ["explicit consent wording", /I consent to/],
        ];
        for (const [name, re] of required) expect(re.test(text), name).toBe(true);
    });

    test("the notice no longer asks for an age confirmation", () => {
        expect(text).not.toMatch(/\b18\b|years old|age of majority|adult/i);
        expect(JSON.stringify(notice.consentPayload())).not.toMatch(/adult|age/i);
    });

    test("an old client that still sends adultConfirmed is accepted only on the supported version (extra field ignored)", () => {
        expect(checkConsent({ ...ok, adultConfirmed: true })).toEqual({ ok: true, version: CONSENT_VERSION });
        expect(checkConsent({ version: "2026-10-19.1", accepted: true, adultConfirmed: true })).toMatchObject({ ok: false, error: "consent_version_unsupported" });
    });

    test("the notice no longer mentions Google/Gemini and makes no compliance or zero-retention claims", () => {
        expect(text).not.toMatch(/gemini|google|gdpr|ccpa|compliant|compliance|zero data retention|hipaa/i);
    });
});
