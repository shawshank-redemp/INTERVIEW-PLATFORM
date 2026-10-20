// Safe one-line description of an error for logs. Raw error objects and messages can
// carry request headers (axios dumps the Authorization header), connection strings,
// or data values (Prisma messages embed the failing query arguments, which may be
// transcript text), so those are never logged verbatim.
const REDACTIONS: RegExp[] = [
    /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
    /\bsk-[A-Za-z0-9_-]{8,}/g,
    /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
    /\bAIza[0-9A-Za-z_-]{20,}/g,
    /\b(?:postgres(?:ql)?|mysql|redis):\/\/\S+/gi,
    /\b(?:password|passwd|pwd|secret|token|api[_-]?key|authorization)\s*[=:]\s*\S+/gi, // key=value pairs
    /\bv1\.\d{10,16}\.[A-Za-z0-9_-]{20,}/g, // interview access tokens
];

// Best-effort pattern matching: it catches common credential shapes, not arbitrary secrets,
// which is why Prisma/axios errors are never logged by message at all (see describeError).
export function redact(text: string): string {
    return REDACTIONS.reduce((out, re) => out.replace(re, "[redacted]"), text);
}

export function describeError(err: unknown): string {
    if (!(err instanceof Error)) return `non-error (${typeof err})`;
    const anyErr = err as Error & { code?: unknown; isAxiosError?: boolean; response?: { status?: number } };
    const parts = [err.name];
    if (typeof anyErr.code === "string") parts.push(`code=${anyErr.code}`);
    if (anyErr.isAxiosError) {
        parts.push(`status=${anyErr.response?.status ?? "none"}`);
        return parts.join(" "); // message can contain the request URL
    }
    if (err.name.startsWith("PrismaClient")) return parts.join(" "); // message embeds query + data
    const firstLine = redact(err.message).split("\n")[0]!.slice(0, 200);
    return firstLine ? `${parts.join(" ")}: ${firstLine}` : parts.join(" ");
}
