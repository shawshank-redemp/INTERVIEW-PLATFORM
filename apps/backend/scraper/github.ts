import axios from "axios";

export class GithubProfileNotFoundError extends Error {}
export class InvalidGithubUsernameError extends Error {}

// GitHub could not be used right now. `kind` decides the HTTP status we answer with;
// `detail` is a short safe tag for logs (an error code or status number, never a
// message, URL, header or response body).
export type GithubFailureKind = "rate_limited" | "timeout" | "unavailable" | "bad_response";
export class GithubUnavailableError extends Error {
  constructor(
    public kind: GithubFailureKind,
    public detail: string,
    public retryAfterSeconds?: number,
  ) {
    super(`GitHub ${kind}`);
  }
}

export const DEFAULT_GITHUB_TIMEOUT_MS = 8_000;
export function githubTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number.parseInt(env.GITHUB_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(n) ? Math.min(30_000, Math.max(1_000, n)) : DEFAULT_GITHUB_TIMEOUT_MS;
}

// GitHub's documented rules: 1-39 characters, alphanumeric or single hyphens, and no
// leading or trailing hyphen. (Underscores belong to Enterprise Managed User handles,
// which have no public profile, so they are rejected too.)
const GITHUB_USERNAME = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
export const isValidGithubUsername = (value: unknown): value is string =>
  typeof value === "string" && GITHUB_USERNAME.test(value);

// Extracts the profile username from a GitHub URL, taking only the first path
// segment so repo URLs (github.com/user/repo) resolve to the owner, not the repo.
// Returns null for non-GitHub URLs; the result still has to pass isValidGithubUsername.
export function extractGithubUsername(input: string): string | null {
  try {
    const url = new URL(input.match(/^https?:\/\//) ? input : `https://${input}`);
    if (!/(^|\.)github\.com$/i.test(url.hostname)) return null;
    const [username] = url.pathname.split("/").filter(Boolean);
    return username || null;
  } catch {
    return null;
  }
}

const MAX_RETRY_AFTER_SECONDS = 3_600;
const NETWORK_ERRORS = new Set(["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "ERR_NETWORK"]);

const clampSeconds = (n: number) => Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(n)));
const headerOf = (headers: any, name: string): string | undefined => {
  const v = headers?.[name] ?? headers?.get?.(name);
  return v === undefined || v === null ? undefined : String(v);
};

// Turns whatever axios threw into a safe, classified error. Nothing from the upstream
// body, headers, URL or message is carried into the result except two numbers.
export function classifyGithubError(err: unknown, signal?: AbortSignal, nowMs = Date.now()): Error {
  const isAxios = axios.isAxiosError(err);
  if (!isAxios && !axios.isCancel(err)) return err as Error; // not an upstream problem: surface as internal

  const code = (err as { code?: string }).code;
  if (code === "ECONNABORTED" || code === "ETIMEDOUT" || (axios.isCancel(err) && signal?.aborted)) {
    return new GithubUnavailableError("timeout", code ?? "deadline");
  }

  const response = isAxios ? err.response : undefined;
  if (!response) {
    if (code === "ERR_BAD_RESPONSE") return new GithubUnavailableError("bad_response", code);
    return new GithubUnavailableError("unavailable", code && NETWORK_ERRORS.has(code) ? code : "network");
  }

  const status = response.status;
  if (status === 404) return new GithubProfileNotFoundError("GitHub user not found");

  const remaining = headerOf(response.headers, "x-ratelimit-remaining");
  const retryAfter = Number(headerOf(response.headers, "retry-after"));
  const reset = Number(headerOf(response.headers, "x-ratelimit-reset"));
  // GitHub signals rate limiting with 429, or 403 plus an exhausted quota / Retry-After.
  if (status === 429 || (status === 403 && (remaining === "0" || Number.isFinite(retryAfter)))) {
    let seconds: number | undefined;
    if (Number.isFinite(retryAfter) && retryAfter > 0) seconds = clampSeconds(retryAfter);
    else if (remaining === "0" && Number.isFinite(reset) && reset * 1000 > nowMs) seconds = clampSeconds((reset * 1000 - nowMs) / 1000);
    return new GithubUnavailableError("rate_limited", `http_${status}`, seconds);
  }
  if (status >= 500) {
    const seconds = status === 503 && Number.isFinite(retryAfter) && retryAfter > 0 ? clampSeconds(retryAfter) : undefined;
    return new GithubUnavailableError("unavailable", `http_${status}`, seconds);
  }
  // 401 (bad GITHUB_TOKEN), other 403s, 422...: GitHub refused us; not something the caller can fix.
  return new GithubUnavailableError("bad_response", `http_${status}`);
}

type ScrapeOptions = { baseUrl?: string; timeoutMs?: number; now?: () => number };

export async function scrapeGitHub(username: string, options: ScrapeOptions = {}) {
  // Defence in depth: never build a GitHub API URL from unvalidated input.
  if (!isValidGithubUsername(username)) throw new InvalidGithubUsernameError("invalid GitHub username");

  const baseUrl = options.baseUrl ?? process.env.GITHUB_API_URL ?? "https://api.github.com";
  const timeoutMs = options.timeoutMs ?? githubTimeoutMs();
  // Two guards: axios' own timeout (socket idle) and an AbortSignal deadline on the
  // whole request, so a server that trickles bytes forever is cut off too. Aborting
  // destroys the underlying connection.
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    const userRepos = await axios.get(`${baseUrl}/users/${encodeURIComponent(username)}/repos`, {
      timeout: timeoutMs,
      signal,
      maxContentLength: 1_000_000, // a profile's first page of repos is a few KB
      // Optional: authenticated requests get a far higher GitHub rate limit than the
      // 60/hour per IP shared by every anonymous caller.
      headers: process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : undefined,
    });

    if (!Array.isArray(userRepos.data)) throw new GithubUnavailableError("bad_response", "not_an_array");

    return userRepos.data.map((x: any) => ({
      name: x.name,
      description: x.description,
      fullName: x.full_name,
      starCount: x.stargazers_count,
    }));
  } catch (err) {
    throw classifyGithubError(err, signal, options.now?.());
  }
}
