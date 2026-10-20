import { describe, expect, test } from "bun:test";
import { describeError, redact } from "./logging";

describe("describeError never leaks sensitive details", () => {
    test("axios-style errors: status only, no URL, headers or token", () => {
        const err = Object.assign(new Error("Request failed with status code 403 for https://api.github.com/users/x/repos"), {
            name: "AxiosError", isAxiosError: true, code: "ERR_BAD_REQUEST", response: { status: 403 },
            config: { headers: { Authorization: "Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789" } },
        });
        const out = describeError(err);
        expect(out).toBe("AxiosError code=ERR_BAD_REQUEST status=403");
        expect(out).not.toMatch(/ghp_|Bearer|api\.github/);
    });

    test("Prisma-style errors: name and code only (the message embeds query data such as transcripts)", () => {
        const err = Object.assign(new Error("Invalid `prisma.message.createMany()` invocation: data: { message: \"my private answer about my salary\" }"), {
            name: "PrismaClientKnownRequestError", code: "P2002",
        });
        const out = describeError(err);
        expect(out).toBe("PrismaClientKnownRequestError code=P2002");
        expect(out).not.toContain("salary");
    });

    test("generic errors keep a short, redacted first line", () => {
        const err = new Error("connect failed postgresql://user:hunter2@db.example:5432/app with key sk-abcdef1234567890 and Bearer abc.def.ghi\nsecond line stack");
        const out = describeError(err);
        expect(out).not.toMatch(/hunter2|sk-abcdef|abc\.def\.ghi|second line/);
        expect(out).toContain("Error: connect failed");
        expect(out.length).toBeLessThan(260);
    });

    test("non-Error values are described by type only", () => {
        expect(describeError("secret string")).toBe("non-error (string)");
        expect(describeError({ token: "x" })).toBe("non-error (object)");
        expect(describeError(undefined)).toBe("non-error (undefined)");
    });

    test("redact covers key=value credentials", () => {
        expect(redact("failed password=hunter2 api_key: abc123 Authorization=xyz")).toBe("failed [redacted] [redacted] [redacted]");
    });

    test("redact covers interview tokens, GitHub tokens and Google keys", () => {
        const text = "t=v1.1800000000000.AbCdEfGhIjKlMnOpQrStUvWxYz012345 gh=ghp_abcdefghijklmnopqrstuvwxyz0123 g=AIzaSyA1234567890abcdefghijklmnop";
        expect(redact(text)).toBe("t=[redacted] gh=[redacted] g=[redacted]");
    });
});
