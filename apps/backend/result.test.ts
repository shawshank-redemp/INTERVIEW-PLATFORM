import { describe, expect, test } from "bun:test";
import { buildEvaluationPrompt, hasSufficientInterviewData } from "./result";

const u = (message: string) => ({ type: "User" as const, message });
const a = (message: string) => ({ type: "Assistant" as const, message });

describe("hasSufficientInterviewData", () => {
    test("accepts a normal interview with whole-turn user transcripts", () => {
        expect(
            hasSufficientInterviewData([
                a("Hello! Tell me about your queue."),
                u("I built it with Redis streams for ordering."),
                a("Okay. What failed?"),
                u("Consumers lagged, so I added partitions."),
            ]),
        ).toBe(true);
    });

    test("rejects an interview where the candidate only said hi", () => {
        expect(hasSufficientInterviewData([a("Hello!"), u("Hi")])).toBe(false);
    });

    test("rejects a single long answer (fewer than 2 substantive turns)", () => {
        expect(hasSufficientInterviewData([a("Q"), u("x".repeat(200))])).toBe(false);
    });

    test("rejects two turns that are too short in total", () => {
        expect(hasSufficientInterviewData([u("I don't know"), u("No idea sorry")])).toBe(false);
    });

    test("ignores assistant-only transcripts", () => {
        expect(hasSufficientInterviewData([a("x".repeat(500)), a("y".repeat(500))])).toBe(false);
    });
});

describe("buildEvaluationPrompt", () => {
    test("includes both user and assistant messages in the given order", () => {
        const createdAt = new Date("2026-01-01T00:00:00Z");
        const prompt = buildEvaluationPrompt([
            { type: "Assistant", message: "first question", createdAt },
            { type: "User", message: "my answer with $& in it", createdAt },
        ]);
        expect(prompt).not.toContain("{{USER_TRANSCRIPT}}");
        expect(prompt.indexOf("first question")).toBeGreaterThan(-1);
        expect(prompt.indexOf("my answer with $& in it")).toBeGreaterThan(prompt.indexOf("first question"));
        expect(prompt).toContain('"type":"Assistant"');
        expect(prompt).toContain('"type":"User"');
    });
});
