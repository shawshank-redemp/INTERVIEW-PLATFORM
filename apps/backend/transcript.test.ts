import { describe, expect, test } from "bun:test";
import { createTranscriptHandler, type TranscriptMessage } from "./transcript";

const silent = { warn() {}, error() {} };

function setup(opts: { failSave?: boolean } = {}) {
    // Mimics the DB unique constraint on itemId + skipDuplicates.
    const rows = new Map<string, TranscriptMessage>();
    let nullKeyed = 0;
    let clock = 1_000;
    const handle = createTranscriptHandler({
        interviewId: "iv1",
        now: () => clock, // frozen: proves ordering doesn't depend on wall-clock gaps
        log: silent,
        store: {
            async saveMessage(m) {
                if (opts.failSave) throw new Error("db down");
                if (m.itemId === null) rows.set(`null-${nullKeyed++}`, m);
                else if (!rows.has(m.itemId)) rows.set(m.itemId, m);
            },
        },
    });
    const ordered = () => [...rows.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return { handle, rows, ordered };
}

const ev = (o: object) => JSON.stringify(o);
const userDone = (item_id: string, transcript: string) =>
    ev({ type: "conversation.item.input_audio_transcription.completed", item_id, content_index: 0, transcript });
const assistantDone = (id: string, transcript: string) =>
    ev({ type: "response.done", response: { output: [{ id, type: "message", role: "assistant", content: [{ type: "output_audio", transcript }] }] } });

describe("transcript handler", () => {
    test("saves user transcription and assistant response", async () => {
        const { handle, ordered } = setup();
        await handle(ev({ type: "input_audio_buffer.committed", item_id: "u1" }));
        await handle(userDone("u1", "I built a queue"));
        await handle(assistantDone("a1", "Okay. How did it scale?"));
        expect(ordered().map((m) => [m.type, m.message])).toEqual([
            ["User", "I built a queue"],
            ["Assistant", "Okay. How did it scale?"],
        ]);
    });

    test("duplicate events do not create duplicate messages", async () => {
        const { handle, rows } = setup();
        await handle(userDone("u1", "hello there"));
        await handle(userDone("u1", "hello there"));
        await handle(assistantDone("a1", "Hi"));
        await handle(assistantDone("a1", "Hi"));
        expect(rows.size).toBe(2);
    });

    test("late user transcription is still ordered before the assistant reply", async () => {
        const { handle, ordered } = setup();
        // Item creation events arrive in conversation order...
        await handle(ev({ type: "input_audio_buffer.committed", item_id: "u1" }));
        await handle(ev({ type: "conversation.item.added", previous_item_id: "u1", item: { id: "a1", role: "assistant" } }));
        // ...but the assistant finishes and is saved BEFORE the user's transcript lands.
        await handle(assistantDone("a1", "Tell me more."));
        await handle(userDone("u1", "I used Postgres for it"));
        expect(ordered().map((m) => m.type)).toEqual(["User", "Assistant"]);
    });

    test("interleaved turns keep conversation order with frozen clock", async () => {
        const { handle, ordered } = setup();
        for (const id of ["u1", "u2"]) {
            await handle(ev({ type: "input_audio_buffer.committed", item_id: id }));
            await handle(ev({ type: "conversation.item.added", item: { id: "a" + id.slice(1), role: "assistant" } }));
        }
        await handle(userDone("u2", "second answer"));
        await handle(assistantDone("a2", "second question"));
        await handle(assistantDone("a1", "first question"));
        await handle(userDone("u1", "first answer"));
        expect(ordered().map((m) => m.message)).toEqual([
            "first answer", "first question", "second answer", "second question",
        ]);
    });

    test("malformed events, failures and empty transcripts are ignored safely", async () => {
        const { handle, rows } = setup();
        await handle("not json");
        await handle("null");
        await handle(ev({ type: "response.done" }));
        await handle(ev({ type: "response.done", response: { output: [{ type: "message" }, null, { type: "function_call" }] } }));
        await handle(ev({ type: "conversation.item.input_audio_transcription.failed", item_id: "u1", error: { code: "x" } }));
        await handle(userDone("u2", "   "));
        expect(rows.size).toBe(0);
    });

    test("store failure is swallowed, not thrown", async () => {
        const { handle } = setup({ failSave: true });
        await expect(handle(userDone("u1", "hello world"))).resolves.toBeUndefined();
    });
});
