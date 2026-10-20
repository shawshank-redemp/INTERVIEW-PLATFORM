import { afterAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the real server (index.ts) as a child process with an unreachable database: no
// real database, no AI provider. Checks the health endpoints and SIGTERM handling end to end.

const children: ChildProcess[] = [];
afterAll(() => children.forEach((c) => c.kill("SIGKILL")));

async function freePort() {
    const s = createServer().listen(0, "127.0.0.1");
    const port = (s.address() as AddressInfo).port;
    await new Promise((r) => s.close(r));
    return port;
}

async function start(env: Record<string, string>) {
    const port = await freePort();
    // Run from an empty directory: Bun auto-loads ".env" from the working directory, and the
    // test must not pick up (or depend on) any local secrets.
    const child = spawn("bun", [join(import.meta.dir, "index.ts")], {
        cwd: mkdtempSync(join(tmpdir(), "interview-mercor-test-")),
        env: {
            PATH: process.env.PATH!, HOME: process.env.HOME!,
            PORT: String(port),
            DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none", // nothing listens on port 1
            ...env,
        },
    });
    children.push(child);
    let output = "";
    child.stdout!.on("data", (d) => (output += d));
    child.stderr!.on("data", (d) => (output += d));
    const deadline = Date.now() + 15_000;
    while (!output.includes("Backend running") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(output).toContain("Backend running");
    return { port, child, output: () => output, exited: new Promise<number | null>((res) => child.on("exit", (c) => res(c))) };
}
const get = (port: number, path: string) => fetch(`http://127.0.0.1:${port}${path}`);

describe("running server: health and shutdown", () => {
    test("/healthz is ok without any dependency; /readyz is 503 when the database is down and leaks nothing", async () => {
        const srv = await start({ INTERVIEW_TOKEN_SECRET: "t".repeat(40), OPENAI_KEY: "sk-test-not-real-0123456789", ALLOWED_ORIGINS: "https://app.example.com", NODE_ENV: "production" });
        const live = await get(srv.port, "/healthz");
        expect(live.status).toBe(200);
        expect(await live.json()).toEqual({ status: "ok" });

        const ready = await get(srv.port, "/readyz");
        const text = await ready.text();
        expect(ready.status).toBe(503);
        expect(JSON.parse(text)).toMatchObject({ status: "not_ready", checks: { database: "unreachable", config: { interviewTokenSecret: true, openaiKey: true, allowedOrigins: true } } });
        expect(text).not.toMatch(/sk-test|ttttt|postgresql|127\.0\.0\.1:1|nobody/);
        expect(ready.headers.get("cache-control")).toBe("no-store");
        srv.child.kill("SIGKILL");
    }, 30_000);

    test("/readyz reports missing configuration by name", async () => {
        const srv = await start({ NODE_ENV: "production" }); // no secret, no key, no allowed origins
        const body = (await (await get(srv.port, "/readyz")).json()) as { checks: { config: unknown } };
        expect(body.checks.config).toEqual({ interviewTokenSecret: false, openaiKey: false, allowedOrigins: false });
        srv.child.kill("SIGKILL");
    }, 30_000);

    test("the models in use are printed at startup (defaults, then overrides)", async () => {
        const a = await start({});
        expect(a.output()).toContain("Models: realtime=gpt-realtime transcription=gpt-4o-mini-transcribe");
        a.child.kill("SIGKILL");
        const b = await start({ OPENAI_REALTIME_MODEL: "custom-rt-model", OPENAI_TRANSCRIPTION_MODEL: "  custom-stt-model " });
        expect(b.output()).toContain("Models: realtime=custom-rt-model transcription=custom-stt-model");
        b.child.kill("SIGKILL");
    }, 30_000);

    test("an invalid model setting stops the server at startup, naming the variable and not echoing the value", async () => {
        const port = await freePort();
        const child = spawn("bun", [join(import.meta.dir, "index.ts")], {
            cwd: mkdtempSync(join(tmpdir(), "interview-mercor-test-")),
            env: { PATH: process.env.PATH!, HOME: process.env.HOME!, PORT: String(port), OPENAI_REALTIME_MODEL: "sk-proj-LEAKCHECK not a model" },
        });
        children.push(child);
        let output = "";
        child.stdout!.on("data", (d) => (output += d));
        child.stderr!.on("data", (d) => (output += d));
        const code = await new Promise<number | null>((res) => child.on("exit", (c) => res(c)));
        expect(code).not.toBe(0);
        expect(output).toContain("OPENAI_REALTIME_MODEL");
        expect(output).not.toMatch(/LEAKCHECK|sk-proj/);
        expect(output).not.toContain("Backend running");
    }, 30_000);

    test("SIGTERM drains and exits 0 promptly, logging nothing sensitive", async () => {
        const srv = await start({ INTERVIEW_TOKEN_SECRET: "t".repeat(40), OPENAI_KEY: "sk-test-not-real-0123456789", ALLOWED_ORIGINS: "https://app.example.com" });
        const t = Date.now();
        srv.child.kill("SIGTERM");
        const code = await srv.exited;
        expect(code).toBe(0);
        expect(Date.now() - t).toBeLessThan(10_000);
        expect(srv.output()).toContain("[shutdown] SIGTERM: draining");
        expect(srv.output()).toContain("[shutdown] done");
        expect(srv.output()).not.toMatch(/sk-test|ttttt|postgresql/);
    }, 30_000);
});
