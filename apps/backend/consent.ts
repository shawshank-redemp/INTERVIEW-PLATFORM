// The consent notice shown before an interview is versioned. The frontend notice
// (apps/frontend/src/lib/consentNotice.ts) carries the same version, and a test keeps
// the two in step. Changing the wording of the notice means bumping this version:
// interviews that consented to an older version can then no longer start sessions.
export const CONSENT_VERSION = "2026-10-20.1";
export const SUPPORTED_CONSENT_VERSIONS: readonly string[] = [CONSENT_VERSION];

export type ConsentCheck =
    | { ok: true; version: string }
    | { ok: false; error: "consent_required" | "consent_version_unsupported"; message: string };

// One checkbox: the candidate must explicitly accept (strictly `true`) the notice version they saw.
export function checkConsent(raw: unknown): ConsentCheck {
    const c = raw as { accepted?: unknown; version?: unknown } | null | undefined;
    if (!c || typeof c !== "object" || c.accepted !== true) {
        return { ok: false, error: "consent_required", message: "You must read the notice and consent before starting." };
    }
    if (typeof c.version !== "string" || !SUPPORTED_CONSENT_VERSIONS.includes(c.version)) {
        return { ok: false, error: "consent_version_unsupported", message: "The consent notice has changed. Please reload the page and review it again." };
    }
    return { ok: true, version: c.version };
}
