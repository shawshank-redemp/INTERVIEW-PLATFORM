import { PreInterviewBody } from "./types";
import {
    extractGithubUsername, GithubProfileNotFoundError, GithubUnavailableError,
    isValidGithubUsername, type GithubFailureKind,
} from "./scraper/github";
import { describeError } from "./logging";
import { checkConsent } from "./consent";

export type PreInterviewResult = { status: number; body: Record<string, unknown>; retryAfterSeconds?: number };

type Deps = {
    tokenSecret: string;
    scrape: (username: string) => Promise<unknown[]>;
    createInterview: (githubMetadata: string, consent: { version: string; at: Date }) => Promise<{ id: string }>;
    issueToken: (interviewId: string, secret: string) => string;
    log?: Pick<Console, "log" | "error">;
    now?: () => Date;
};

// What the client sees for each way GitHub can fail. Fixed text: nothing from GitHub's
// response is ever forwarded, and the statuses are ours, not GitHub's.
const GITHUB_FAILURES: Record<GithubFailureKind, { status: number; error: string; message: string }> = {
    rate_limited: { status: 503, error: "github_rate_limited", message: "GitHub is limiting requests right now. Please try again in a few minutes." },
    unavailable: { status: 503, error: "github_unavailable", message: "GitHub is temporarily unavailable. Please try again shortly." },
    timeout: { status: 504, error: "github_timeout", message: "GitHub took too long to respond. Please try again." },
    bad_response: { status: 502, error: "github_error", message: "We couldn't load that GitHub profile right now. Please try again later." },
};

export async function preInterview(body: unknown, deps: Deps): Promise<PreInterviewResult> {
    const { tokenSecret, scrape, createInterview, issueToken, log = console, now = () => new Date() } = deps;
    try {
        const parsed = PreInterviewBody.safeParse(body);
        if (!parsed.success) return { status: 400, body: { message: "Incorrect body" } };

        // Consent comes first: without it nothing is fetched, stored or sent anywhere.
        const consent = checkConsent(parsed.data.consent);
        if (!consent.ok) return { status: 400, body: { error: consent.error, message: consent.message } };

        const username = extractGithubUsername(parsed.data.github);
        if (!username) {
            return { status: 400, body: { message: "Please provide a valid GitHub profile URL, e.g. https://github.com/username" } };
        }
        if (!isValidGithubUsername(username)) {
            return { status: 400, body: { message: "That doesn't look like a valid GitHub username." } };
        }

        const repos = await scrape(username);
        const interview = await createInterview(JSON.stringify(repos), { version: consent.version, at: now() });
        log.log(`Interview created: ${interview.id} (${repos.length} repos)`);

        // The token is the only credential for this interview (session, result, finish).
        return { status: 200, body: { id: interview.id, token: issueToken(interview.id, tokenSecret) } };
    } catch (err) {
        if (err instanceof GithubProfileNotFoundError) {
            return { status: 404, body: { message: "We couldn't find that GitHub profile. Please check the username and try again." } };
        }
        if (err instanceof GithubUnavailableError) {
            const failure = GITHUB_FAILURES[err.kind];
            log.error(`GitHub request failed: kind=${err.kind} detail=${err.detail}`);
            return {
                status: failure.status,
                body: { error: failure.error, message: failure.message },
                ...(err.retryAfterSeconds ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
            };
        }
        log.error(`Pre-interview failed: ${describeError(err)}`);
        return { status: 500, body: { error: "internal_error", message: "Something went wrong." } };
    }
}
