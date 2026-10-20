// The notice shown before an interview starts. CONSENT_VERSION must equal the backend's
// CONSENT_VERSION (apps/backend/consent.ts) and RETENTION_DAYS its RETENTION_DAYS;
// a backend test checks both, and that every statement below is still present.
// Whenever the wording changes, bump the version in BOTH places.
export const CONSENT_VERSION = "2026-10-20.1";
export const RETENTION_DAYS = 30;

export const CONSENT_POINTS: { title: string; text: string }[] = [
    {
        title: "Live audio goes to OpenAI",
        text: "Your voice is sent live to OpenAI, which runs the AI interviewer and transcribes what you say. Our application does not record or store audio.",
    },
    {
        title: "We store a written transcript",
        text: `We store the written transcript of the conversation, your score and your feedback in our database for ${RETENTION_DAYS} days after the interview is created, then delete them. You can delete them earlier from your results page.`,
    },
    {
        title: "OpenAI also writes your evaluation",
        text: "After the interview, the transcript is sent to OpenAI again to produce your evaluation.",
    },
    {
        title: "Provider logs and backups are separate",
        text: "OpenAI states that data sent through its API is not used to train its models by default, and that it may keep API logs for up to 30 days for abuse monitoring. Those provider logs, and backups of our database, follow their own retention periods. Deleting your data here does not remove them.",
    },
    {
        title: "Your GitHub profile",
        text: "To personalise the questions we fetch the public repositories of the GitHub profile you enter and share their names and descriptions with OpenAI. We cannot verify that you own that profile.",
    },
];

export const CONSENT_CHECKBOX_LABEL =
    "I consent to my interview audio, transcript and GitHub repository details being processed as described above.";

// What the backend expects in the pre-interview request.
export const consentPayload = () => ({ version: CONSENT_VERSION, accepted: true });
