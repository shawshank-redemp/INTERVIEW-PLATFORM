// The per-interview access token travels in the URL fragment (#k=...), which the
// browser never sends to servers or in Referer headers, so a refresh or a saved
// link resumes the interview. It is mirrored to sessionStorage (this tab only).
const storageKey = (interviewId: string) => `interview-token:${interviewId}`;

export function saveInterviewToken(interviewId: string, token: string) {
    try {
        sessionStorage.setItem(storageKey(interviewId), token);
    } catch {
        // storage unavailable: the URL fragment still carries the token
    }
}

export function getInterviewToken(interviewId: string | undefined): string | null {
    if (!interviewId) return null;
    const fromUrl = new URLSearchParams(window.location.hash.slice(1)).get("k");
    if (fromUrl) {
        saveInterviewToken(interviewId, fromUrl);
        return fromUrl;
    }
    try {
        return sessionStorage.getItem(storageKey(interviewId));
    } catch {
        return null;
    }
}

export const tokenHash = (token: string | null) => (token ? `#k=${token}` : "");

export function clearInterviewToken(interviewId: string) {
    try {
        sessionStorage.removeItem(storageKey(interviewId));
    } catch {
        // nothing to clear
    }
}
