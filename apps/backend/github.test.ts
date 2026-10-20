import { afterEach, describe, expect, spyOn, test } from "bun:test";
import axios from "axios";
import {
    extractGithubUsername, GithubProfileNotFoundError, InvalidGithubUsernameError,
    isValidGithubUsername, scrapeGitHub,
} from "./scraper/github";

describe("isValidGithubUsername", () => {
    test("accepts valid usernames, including the 1- and 39-character limits", () => {
        for (const ok of ["a", "octocat", "Octo-Cat", "a-b-c", "user123", "123", "a".repeat(39), "a-" + "b".repeat(37)]) {
            expect(isValidGithubUsername(ok)).toBe(true);
        }
    });

    test("rejects empty, over-long, and badly placed hyphens", () => {
        for (const bad of ["", "a".repeat(40), "a".repeat(200), "-abc", "abc-", "a--b", "-", "--"]) {
            expect(isValidGithubUsername(bad)).toBe(false);
        }
    });

    test("rejects characters that could alter the API URL or aren't allowed by GitHub", () => {
        for (const bad of [
            "octo cat", "octo_cat", "octo.cat", "octo/cat", "..", "../admin", "octo%2Fcat", "octo%00",
            "octocat?x=1", "octocat#frag", "octocat@evil", "octo\ncat", "octo\tcat", " octocat", "octocat ", "ünïcode", "名前", "<script>", "a/../b",
        ]) {
            expect(isValidGithubUsername(bad)).toBe(false);
        }
    });

    test("rejects non-strings", () => {
        for (const bad of [undefined, null, 42, {}, ["octocat"]]) expect(isValidGithubUsername(bad)).toBe(false);
    });
});

describe("extractGithubUsername", () => {
    test("takes the first path segment of github.com URLs", () => {
        expect(extractGithubUsername("https://github.com/octocat")).toBe("octocat");
        expect(extractGithubUsername("github.com/octocat/hello-world")).toBe("octocat");
        expect(extractGithubUsername("http://www.github.com/octocat/")).toBe("octocat");
    });
    test("rejects other hosts and unparseable input", () => {
        for (const bad of ["https://evil.com/octocat", "https://github.com.evil.com/octocat", "https://github.com/", "", "not a url at all %%"]) {
            expect(extractGithubUsername(bad)).toBeNull();
        }
    });
    test("percent-encoded or dotted segments survive extraction but fail validation", () => {
        for (const url of ["https://github.com/octo%2Fcat", "https://github.com/%2e%2e", "https://github.com/octo..cat"]) {
            const name = extractGithubUsername(url);
            expect(name === null || !isValidGithubUsername(name)).toBe(true);
        }
    });
});

describe("scrapeGitHub", () => {
    afterEach(() => { delete process.env.GITHUB_TOKEN; });

    test("refuses invalid usernames without making any request", async () => {
        const get = spyOn(axios, "get");
        for (const bad of ["", "a".repeat(40), "../x", "a b", "octo/cat"]) {
            await expect(scrapeGitHub(bad)).rejects.toBeInstanceOf(InvalidGithubUsernameError);
        }
        expect(get).not.toHaveBeenCalled();
        get.mockRestore();
    });

    test("builds the API URL only from a validated, encoded username", async () => {
        const get = spyOn(axios, "get").mockResolvedValue({ data: [{ name: "r", description: null, full_name: "octocat/r", stargazers_count: 3 }] } as any);
        const repos = await scrapeGitHub("octocat");
        expect(get.mock.calls[0]![0]).toBe("https://api.github.com/users/octocat/repos");
        expect(repos).toEqual([{ name: "r", description: null, fullName: "octocat/r", starCount: 3 }]);
        get.mockRestore();
    });

    test("GitHub 404 becomes GithubProfileNotFoundError", async () => {
        const err = Object.assign(new Error("nf"), { isAxiosError: true, response: { status: 404 } });
        const get = spyOn(axios, "get").mockRejectedValue(err);
        await expect(scrapeGitHub("ghost-user")).rejects.toBeInstanceOf(GithubProfileNotFoundError);
        get.mockRestore();
    });
});
