import { createHmac, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";

// Per-interview access token: v1.<expiresAtMs>.<base64url HMAC-SHA256(secret, "v1.<id>.<expiresAtMs>")>
// Stateless (nothing stored), bound to one interview id, expires. Individual tokens
// can't be revoked; rotating INTERVIEW_TOKEN_SECRET invalidates all of them.
export const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_SECRET_LENGTH = 32;
const VERSION = "v1";

export const isUsableSecret = (secret: unknown): secret is string =>
    typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH;

const sign = (secret: string, id: string, expiresAt: string) =>
    createHmac("sha256", secret).update(`${VERSION}.${id}.${expiresAt}`).digest("base64url");

export function issueToken(interviewId: string, secret: string, now = Date.now()): string {
    if (!isUsableSecret(secret)) throw new Error("INTERVIEW_TOKEN_SECRET is missing or too short");
    const expiresAt = String(now + TOKEN_TTL_MS);
    return `${VERSION}.${expiresAt}.${sign(secret, interviewId, expiresAt)}`;
}

// Never throws: anything malformed, expired, for another interview or signed
// with another secret is simply "not valid".
export function verifyToken(token: unknown, interviewId: unknown, secret: unknown, now = Date.now()): boolean {
    if (typeof token !== "string" || typeof interviewId !== "string" || !isUsableSecret(secret)) return false;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== VERSION) return false;
    const [, expiresAt, signature] = parts as [string, string, string];
    if (!/^\d{1,16}$/.test(expiresAt) || Number(expiresAt) <= now) return false;
    const expected = Buffer.from(sign(secret, interviewId, expiresAt));
    const given = Buffer.from(signature);
    return given.length === expected.length && timingSafeEqual(given, expected);
}

// Fails closed: with no usable secret nothing is accessible (503), never open.
export function requireInterviewToken(
    getSecret: () => string | undefined = () => process.env.INTERVIEW_TOKEN_SECRET,
): RequestHandler<{ interviewId: string }> {
    return (req, res, next) => {
        const secret = getSecret();
        if (!isUsableSecret(secret)) {
            console.error("INTERVIEW_TOKEN_SECRET is missing or shorter than 32 characters");
            return res.status(503).json({ error: "not_configured", message: "Interview service is not available." });
        }
        const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
        // Checked before any database lookup, so a caller can't probe which ids exist.
        if (!verifyToken(bearer, req.params.interviewId, secret)) {
            return res
                .status(401)
                .set("WWW-Authenticate", "Bearer")
                .json({ error: "unauthorized", message: "Missing or invalid interview token." });
        }
        next();
    };
}
