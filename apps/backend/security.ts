import cors from "cors";
import type { Express, RequestHandler } from "express";
import express from "express";
import rateLimit from "express-rate-limit";

// ---- configuration (all from env; defaults are conservative guesses, tune with load tests)

const int = (value: string | undefined, fallback: number) => {
    const n = Number.parseInt(value ?? "", 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function loadSecurityConfig(env: Record<string, string | undefined> = process.env) {
    const production = env.NODE_ENV === "production";
    const configured = (env.ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((o) => o.trim().replace(/\/$/, ""))
        .filter(Boolean);
    return {
        // Browsers only. Unset in production = no cross-origin access at all (fail closed).
        allowedOrigins: configured.length || production ? configured : ["http://localhost:3000", "http://127.0.0.1:3000"],
        production,
        // Number of reverse-proxy hops in front of the app (e.g. 1 on most PaaS hosts).
        // Needed for per-IP limits to see the real client IP instead of the proxy's.
        trustProxy: env.TRUST_PROXY ? int(env.TRUST_PROXY, 0) : 0,
        limits: {
            preInterviewPerIpHour: int(env.RATE_LIMIT_PRE_INTERVIEW_PER_IP_HOUR, 10),
            interviewsGlobalHour: int(env.RATE_LIMIT_INTERVIEWS_GLOBAL_HOUR, 100),
            sessionPerIpHour: int(env.RATE_LIMIT_SESSION_PER_IP_HOUR, 30),
            sessionsGlobalHour: int(env.RATE_LIMIT_SESSIONS_GLOBAL_HOUR, 150),
            readPerIpMinute: int(env.RATE_LIMIT_READ_PER_IP_MINUTE, 120),
            deletePerIpHour: int(env.RATE_LIMIT_DELETE_PER_IP_HOUR, 20),
        },
    };
}
export type SecurityConfig = ReturnType<typeof loadSecurityConfig>;

// ---- app-wide middleware

// Applies the CORS allowlist, body-size limits and response headers. Call before routes.
export function applySecurity(app: Express, config: SecurityConfig) {
    app.disable("x-powered-by");
    if (config.trustProxy) app.set("trust proxy", config.trustProxy);

    app.use((_req, res, next) => {
        res.set("X-Content-Type-Options", "nosniff");
        // Transcripts and results must not be stored by browsers or shared caches.
        res.set("Cache-Control", "no-store");
        next();
    });

    // Requests without an Origin header (curl, server-to-server) are not browsers, so
    // CORS doesn't apply to them; the token, not CORS, is what protects the data.
    app.use(
        cors({
            origin(origin, callback) {
                callback(null, !origin || config.allowedOrigins.includes(origin));
            },
            methods: ["GET", "POST", "DELETE", "OPTIONS"],
            allowedHeaders: ["Content-Type", "Authorization"],
            maxAge: 600,
        }),
    );

    app.use(express.json({ limit: "16kb" })); // bodies are tiny (a GitHub URL)
    app.use(express.text({ type: ["application/sdp", "text/plain"], limit: "64kb" })); // matches MAX_SDP_BYTES
}

// ---- rate limiters (in-memory: per process; they reset on restart and multiply by instance count)

const tooMany = (message: string) => ({ error: "rate_limited", message });

export function createLimiters({ limits }: Pick<SecurityConfig, "limits">) {
    const perIp = (windowMs: number, max: number, message: string): RequestHandler =>
        rateLimit({ windowMs, limit: max, standardHeaders: "draft-7", legacyHeaders: false, message: tooMany(message) });
    // One shared counter for everyone: caps total spend however many IPs the caller has.
    // Trade-off: a distributed attacker can exhaust it and lock out legitimate users.
    const global = (windowMs: number, max: number, message: string): RequestHandler =>
        rateLimit({
            windowMs, limit: max, standardHeaders: "draft-7", legacyHeaders: false,
            keyGenerator: () => "global", message: tooMany(message),
        });
    const HOUR = 60 * 60 * 1000;
    const MINUTE = 60 * 1000;
    return {
        preInterviewPerIp: perIp(HOUR, limits.preInterviewPerIpHour, "Too many interviews started from this address. Try again later."),
        interviewsGlobal: global(HOUR, limits.interviewsGlobalHour, "The service is at capacity. Please try again later."),
        sessionPerIp: perIp(HOUR, limits.sessionPerIpHour, "Too many interview sessions from this address. Try again later."),
        sessionsGlobal: global(HOUR, limits.sessionsGlobalHour, "The service is at capacity. Please try again later."),
        readPerIp: perIp(MINUTE, limits.readPerIpMinute, "Too many requests. Please slow down."),
        deletePerIp: perIp(HOUR, limits.deletePerIpHour, "Too many deletion requests from this address. Try again later."),
    };
}
