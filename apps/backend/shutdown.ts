import { describeError } from "./logging";

type Server = { close(cb?: (err?: Error) => void): unknown; closeIdleConnections?: () => void };

type Deps = {
    server: Server;
    // Ends this process's live interview sessions; returns their OpenAI call ids.
    endAllLiveSessions: () => string[];
    hangup: (callId: string) => Promise<void>;
    // Background work started by requests (evaluations) that should get a chance to finish.
    pendingWork: () => Promise<unknown>[];
    disconnect: () => Promise<void>;
    exit?: (code: number) => void;
    timeoutMs?: number;
    log?: Pick<Console, "log" | "warn" | "error">;
};

const settled = (promises: Promise<unknown>[]) => Promise.allSettled(promises);
const bounded = <T>(p: Promise<T>, ms: number) =>
    new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        p.then(() => { clearTimeout(t); resolve(); }, () => { clearTimeout(t); resolve(); });
    });

// Order matters: stop taking traffic, end live calls, let in-flight work finish, close the
// database. A deadline guarantees the process still exits if something hangs, so the
// platform's SIGKILL never has to do it. Idempotent: repeated signals share one shutdown.
export function createShutdown({
    server, endAllLiveSessions, hangup, pendingWork, disconnect, exit = (c) => process.exit(c), timeoutMs = 15_000, log = console,
}: Deps) {
    let draining = false;
    let running: Promise<void> | undefined;

    async function run(reason: string, exitCode: number) {
        log.log(`[shutdown] ${reason}: draining`);
        let forced = false;
        const deadline = setTimeout(() => {
            forced = true;
            log.error(`[shutdown] deadline of ${timeoutMs}ms reached, exiting`);
            exit(1);
        }, timeoutMs);
        (deadline as { unref?: () => void }).unref?.();

        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeIdleConnections?.();

        // Live interviews: end the sideband and hang up so the candidate's browser sees a clear
        // disconnect (it shows "connection lost") instead of a silently untranscribed call.
        const callIds = endAllLiveSessions();
        await bounded(settled(callIds.map((id) => hangup(id).catch(() => log.warn("[shutdown] hangup failed")))), 3_000);

        await bounded(settled(pendingWork()), Math.max(1_000, timeoutMs - 5_000));
        await bounded(closed, 2_000);
        await bounded(disconnect().catch(() => log.warn("[shutdown] database disconnect failed")), 2_000);

        clearTimeout(deadline);
        if (!forced) {
            log.log(`[shutdown] done (${callIds.length} live call(s) ended)`);
            exit(exitCode);
        }
    }

    return {
        isDraining: () => draining,
        shutdown(reason = "requested", exitCode = 0) {
            draining = true;
            return (running ??= run(reason, exitCode));
        },
    };
}

// SIGTERM is what hosting platforms send on deploy/scale-down; SIGINT is Ctrl-C.
export function installProcessHandlers(shutdown: (reason: string, exitCode?: number) => Promise<void>, log: Pick<Console, "error"> = console) {
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    process.once("SIGINT", () => void shutdown("SIGINT"));
    // A stray rejected promise must not take the server down or leak details into logs.
    process.on("unhandledRejection", (reason) => log.error(`[process] unhandled rejection: ${describeError(reason)}`));
    // After an uncaught exception state is unknown: drain what we can and exit non-zero so the platform restarts us.
    process.on("uncaughtException", (err) => {
        log.error(`[process] uncaught exception: ${describeError(err)}`);
        void shutdown("uncaughtException", 1);
    });
}
