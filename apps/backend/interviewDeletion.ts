// Candidate-requested hard deletion (DELETE /api/v1/interview/:id). Irreversible.
// The route has already verified the interview token before this runs.
export interface DeletionStore {
    // One transaction: the messages, then the interview. Idempotent: deleting an
    // interview that doesn't exist (any more) deletes nothing and does not fail.
    deleteInterview(id: string): Promise<{ interviews: number; messages: number }>;
}

type Deps = {
    store: DeletionStore;
    // In-memory live sessions for this interview (stops the sideband from receiving
    // more events). Returns the OpenAI call ids that were open.
    endLiveSessions: (interviewId: string) => string[];
    hangup: (callId: string) => Promise<void>;
    log?: Pick<Console, "log" | "error">;
};

export async function deleteInterviewData(id: string, { store, endLiveSessions, hangup, log = console }: Deps) {
    // Database first: that is the irreversible step the user asked for. Any transcript
    // write arriving after it hits the foreign key and is dropped (it cannot recreate
    // a deleted row), and an evaluation finishing later updates zero rows.
    const deleted = await store.deleteInterview(id);

    const callIds = endLiveSessions(id);
    for (const callId of callIds) {
        hangup(callId).catch(() => log.error(`Hangup after deletion failed for ${id}`));
    }
    // Counts only; never contents.
    log.log(`Interview deleted by request: ${id} (${deleted.messages} messages${callIds.length ? `, ${callIds.length} live call(s) ended` : ""})`);
    return deleted;
}
