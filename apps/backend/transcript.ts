import { describeError } from "./logging";

export type TranscriptMessage = {
    interviewId: string;
    type: "User" | "Assistant";
    message: string;
    itemId: string | null;
    createdAt: Date;
};

export type MessageStore = {
    // Must be idempotent on itemId: saving the same itemId twice is a no-op.
    saveMessage(message: TranscriptMessage): Promise<void>;
};

type Logger = Pick<Console, "warn" | "error">;

// Turns the Realtime events of one call into ordered, de-duplicated transcript rows.
//
// Ordering: input-transcription "completed" events are not guaranteed to arrive in
// conversation order (they can even land after the assistant's reply). So a row is
// timestamped when its conversation item is *created* (input_audio_buffer.committed /
// conversation.item.added), which does arrive in conversation order, and not when
// its text arrives. Stamps are strictly increasing so equal-millisecond events
// can't tie.
export function createTranscriptHandler({
    interviewId,
    store,
    now = Date.now,
    log = console,
}: {
    interviewId: string;
    store: MessageStore;
    now?: () => number;
    log?: Logger;
}) {
    const itemTimes = new Map<string, Date>();
    let lastStamp = 0;

    const stamp = () => {
        lastStamp = Math.max(now(), lastStamp + 1);
        return new Date(lastStamp);
    };
    const remember = (itemId: unknown) => {
        if (typeof itemId === "string" && itemId && !itemTimes.has(itemId)) {
            itemTimes.set(itemId, stamp());
        }
    };
    const timeFor = (itemId: string | null) =>
        (itemId && itemTimes.get(itemId)) || stamp();

    async function save(type: "User" | "Assistant", message: string, itemId: string | null) {
        const text = message.trim();
        if (!text) return;
        try {
            await store.saveMessage({ interviewId, type, message: text, itemId, createdAt: timeFor(itemId) });
        } catch (err) {
            log.error(`Failed to save ${type} transcript (item ${itemId ?? "n/a"}): ${describeError(err)}`);
        }
    }

    return async function handleEvent(raw: string) {
        let event: any;
        try {
            event = JSON.parse(raw);
        } catch {
            log.warn("Ignoring malformed Realtime event");
            return;
        }
        if (!event || typeof event.type !== "string") return;

        switch (event.type) {
            case "input_audio_buffer.committed":
                remember(event.item_id);
                break;

            case "conversation.item.added":
            case "conversation.item.created":
                remember(event.item?.id);
                break;

            case "conversation.item.input_audio_transcription.completed":
                if (typeof event.item_id === "string" && typeof event.transcript === "string") {
                    await save("User", event.transcript, event.item_id);
                }
                break;

            case "conversation.item.input_audio_transcription.failed":
                log.warn(
                    `User transcription failed (item ${event.item_id}): ${event.error?.code ?? "unknown"}`,
                );
                break;

            case "response.done": {
                const output = Array.isArray(event.response?.output) ? event.response.output : [];
                for (const item of output) {
                    if (!item || item.type !== "message" || !Array.isArray(item.content)) continue;
                    const text = item.content
                        .filter((c: any) => c?.type === "output_audio" && typeof c.transcript === "string")
                        .map((c: any) => c.transcript)
                        .join(" ");
                    await save("Assistant", text, typeof item.id === "string" ? item.id : null);
                }
                break;
            }
        }
    };
}
