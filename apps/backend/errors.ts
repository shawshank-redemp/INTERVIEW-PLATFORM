import type { ErrorRequestHandler, Response } from "express";
import { describeError } from "./logging";

// The single shape of an unexpected-failure response. Nothing about the cause
// (message, stack, driver or provider details) reaches the client.
export function sendInternalError(res: Response) {
    return res.status(500).json({ error: "internal_error", message: "Something went wrong." });
}

// Last middleware: turns anything a route throws (Express 5 forwards async
// rejections here) and body-parser failures into consistent JSON.
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
    if (res.headersSent) return next(err);

    const status = typeof err?.status === "number" && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 413) return res.status(413).json({ error: "payload_too_large", message: "Request body is too large." });
    if (status === 400 && err?.type === "entity.parse.failed") {
        return res.status(400).json({ error: "invalid_json", message: "Request body is not valid JSON." });
    }
    if (status < 500) return res.status(status).json({ error: "bad_request", message: "Invalid request." });

    console.error(`Unhandled error in ${req.method} ${req.route?.path ?? "(unmatched)"}: ${describeError(err)}`);
    sendInternalError(res);
};
