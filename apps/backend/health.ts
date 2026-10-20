// Liveness and readiness. Neither calls an AI provider, and neither returns secrets,
// connection strings, error messages or versions: only fixed words.
//
//   GET /healthz  process is up (no dependencies)  -> 200 {status:"ok"}
//   GET /readyz   safe to receive traffic          -> 200 / 503 with per-check results

export type DatabaseProblem = "unreachable" | "schema_outdated";
export class DatabaseCheckError extends Error {
    constructor(public problem: DatabaseProblem) {
        super(`database ${problem}`);
    }
}

export type ReadinessBody = {
    status: "ready" | "not_ready" | "draining";
    checks: {
        database: "ok" | DatabaseProblem | "timeout";
        config: { interviewTokenSecret: boolean; openaiKey: boolean; allowedOrigins: boolean };
    };
};

type Deps = {
    // Resolves if the database answers and has the schema this build needs; otherwise
    // throws DatabaseCheckError.
    checkDatabase: () => Promise<void>;
    config: () => ReadinessBody["checks"]["config"];
    isDraining: () => boolean;
    now?: () => number;
    // Readiness is public, so a burst of probes must not become a burst of queries.
    cacheMs?: number;
    timeoutMs?: number;
};

export function createReadiness({ checkDatabase, config, isDraining, now = Date.now, cacheMs = 5_000, timeoutMs = 2_000 }: Deps) {
    let cached: { at: number; value: Promise<{ status: number; body: ReadinessBody }> } | undefined;

    async function evaluate(): Promise<{ status: number; body: ReadinessBody }> {
        const cfg = config();
        let database: ReadinessBody["checks"]["database"] = "ok";
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                checkDatabase(),
                new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs); }),
            ]);
        } catch (err) {
            database = err instanceof DatabaseCheckError ? err.problem : err instanceof Error && err.message === "timeout" ? "timeout" : "unreachable";
        } finally {
            clearTimeout(timer);
        }
        const ready = database === "ok" && cfg.interviewTokenSecret && cfg.openaiKey && cfg.allowedOrigins;
        return { status: ready ? 200 : 503, body: { status: ready ? "ready" : "not_ready", checks: { database, config: cfg } } };
    }

    return async function readiness() {
        // Draining is reported immediately and never cached, so load balancers stop sending traffic at once.
        if (isDraining()) {
            return { status: 503, body: { status: "draining", checks: { database: "ok", config: config() } } as ReadinessBody };
        }
        if (!cached || now() - cached.at >= cacheMs) cached = { at: now(), value: evaluate() };
        return cached.value;
    };
}
