# Should AI screen technical interviews?

**Decision:** should an AI interviewer's score decide who moves on to a human interview?
I would not let it decide alone. I would use it to flag clear strong and borderline
candidates, and have a person review the borderline group. Nobody is rejected by the
AI alone until agreement with human raters is measured.

## The problem

Early technical rounds take recruiter and engineer time, and candidates often get no
detailed feedback on how they did. An AI interviewer that asks about a candidate's own
GitHub projects could give a first-round signal and feedback, but only if its score
agrees with people.

## Who it is for

- **Candidates** who want to be tested on their own projects and get feedback.
- **Recruiters** who need a first-round signal, reviewed by a person.

## Options

| Option | What it does | Main risk |
|---|---|---|
| **A. AI decides alone** | Low scores are rejected automatically | A strong candidate is rejected by mistake, with no review |
| **B. AI ranks, a person decides** | The score sorts candidates; a recruiter reviews everyone | Adds a review step without reducing time much |
| **C. AI flags, a person reviews the middle** | Clear strong and clear weak cases are handled; the borderline group goes to a human | The thresholds need evidence before they are trusted |

**I would ship C, not A.** The worst error is rejecting a strong candidate, and we have
no measured agreement with humans yet.

## What we have tested

- **Pilot:** 10 people used the interview on their own GitHub repositories.
- **What they said:** all 10 found it useful, and said the questions tested how well they
  understood their own projects. 
- **What we have not measured yet:** whether the AI score agrees with human raters, how many
  people finish the interview, and a written usefulness rating.

## Risks

- **Candidates with no public repositories** have less for the interview to assess. This
  is a fairness risk, not just a quality risk.
- **Wrong scores.** A high or low score could be wrong, so no score should decide alone.
- **Consent.** The person who enters a GitHub URL may not be its owner. The consent step
  records their agreement, but the application cannot check ownership.
- **Stored conversations.** Transcripts are kept for 30 days and can be deleted by the
  candidate. Deletion does not remove copies held by the AI provider or in backups (see
  the data section below).

## Metrics I would track

- Interview completion rate.
- Agreement between the AI score and a human rater on the same transcript.
- Share of candidates in the human-review group.
- Written usefulness rating from candidates, 1 to 5.
- Deletion requests, and whether purges run on schedule.

## Next steps

1. Send the 10 pilot users a short written follow-up to get their feedback in writing.
2. Run a human-agreement test: 5 to 8 completed interviews, each scored by two people.
3. Use the results to set the thresholds for the review group.
4. Only then decide whether the score can do more than flag.

---

# Technical details


## Overview

AI Interview Platform is a real-time voice interviewing application that conducts personalized technical interviews based on a candidate's GitHub profile. The platform analyzes public repositories, generates contextual interview questions using OpenAI's Realtime API, conducts a low-latency voice interview over WebRTC, transcribes responses in real time using OpenAI's input-audio transcription, and produces an AI-generated evaluation with feedback and scoring.

## Features

* Personalized interview generation from GitHub repositories
* Real-time voice conversations using OpenAI Realtime API
* Low-latency audio streaming with WebRTC
* Live speech transcription using OpenAI Realtime input-audio transcription
* Automatic interview transcript storage
* AI-generated interview score and feedback
* PostgreSQL database integration with Prisma ORM

## Technology Stack

### Frontend

* React
* TypeScript
* Bun
* Tailwind CSS
* WebRTC

### Backend

* Node.js
* Express
* TypeScript

### Database

* PostgreSQL
* Prisma ORM

### AI & Speech

* OpenAI Realtime API
* GPT Realtime
* OpenAI Realtime input-audio transcription (gpt-4o-mini-transcribe)

## System Workflow

1. The user submits a GitHub profile URL.
2. The backend retrieves repository metadata from GitHub.
3. An interview session is created and stored in PostgreSQL.
4. The browser establishes a WebRTC connection with the OpenAI Realtime API through the backend.
5. The AI interviewer conducts a personalized voice interview.
6. User speech is transcribed by OpenAI and saved by the backend over its sideband connection.
7. All conversations are stored for evaluation.
8. After the interview, the AI generates a final score and detailed feedback.

See [DEPLOYMENT.md](DEPLOYMENT.md) for the deployment checklist, environment variables, migrations and health checks.

## Data retention, consent and deletion

- **Consent.** The landing form shows a versioned notice and requires one consent checkbox. The server enforces it: `POST /api/v1/pre-interview` rejects requests without valid consent, stores `consentedAt` / `consentVersion` on the interview, and `POST /api/v1/session/:id` refuses interviews without a recorded, supported consent (this includes interviews created before consent existed). The notice text lives in `apps/frontend/src/lib/consentNotice.ts`; its version must match `apps/backend/consent.ts` (a test checks this). Changing the wording means bumping the version in both places. Consent is given by whoever enters the GitHub URL; the application cannot verify they own that profile.
- **Retention: 30 days.** Interviews (transcript, score, feedback) are deleted 30 days after `Interview.createdAt`. This is a policy, not an automatic process: **nothing deletes data until you schedule the purge below.**
- **Purge script.** From `apps/backend`:
  ```bash
  bun run purge             # dry run: prints how many interviews would be deleted (default)
  bun run purge --execute   # deletes them (and their messages) in bounded, transactional batches
  ```
  It is idempotent, deletes at most 5,000 interviews per run (run it again for more), and logs counts only. It prints the target database host/name (no credentials) so you can confirm what it is about to touch. Always do a dry run first: the first `--execute` after migrating also removes legacy interviews that are already older than 30 days.
- **Scheduling (not configured by this repository).** Any scheduler that can run the command with `DATABASE_URL` set works, for example a GitHub Actions cron job (free for public repos; check limits for private ones):
  ```yaml
  # .github/workflows/purge.yml  (example only; add it and the DATABASE_URL secret yourself)
  on:
    schedule: [{ cron: "17 3 * * *" }]
  jobs:
    purge:
      runs-on: ubuntu-latest
      steps:
        - uses: actions/checkout@v4
        - uses: oven-sh/setup-bun@v2
        - run: bun install --frozen-lockfile
        - run: bun run purge --execute
          working-directory: apps/backend
          env: { DATABASE_URL: "${{ secrets.DATABASE_URL }}" }
  ```
  or your host's cron feature. Verify the first scheduled run in its logs before relying on it.
- **Candidate deletion.** The results page has a "Delete my data" action (with confirmation) calling `DELETE /api/v1/interview/:id` with the interview token. It permanently deletes the interview and its messages in one transaction and is idempotent. It does **not** remove provider-side logs (OpenAI states it may keep API logs for up to 30 days for abuse monitoring) or copies in database backups, which this application cannot control.
- **Evaluation provider.** Post-interview evaluation uses the OpenAI Responses API (`OPENAI_EVAL_MODEL`, default `gpt-6.1-sol`) with `store: false`. Zero Data Retention is **not** enabled by this application; it requires prior approval from OpenAI.

## Project Structure

```text
apps/
├── frontend/
└── backend/

packages/
```

## Installation

Clone the repository.

```bash
git clone https://github.com/shawshank-redemp/INTERVIEW-PLATFORM.git
```

Install dependencies.

```bash
bun install
```

Configure the environment variables.

```env
OPENAI_KEY=your_openai_api_key
# Model used for the post-interview evaluation (OpenAI Responses API). Default: gpt-6.1-sol
# OPENAI_EVAL_MODEL=gpt-6.1-sol
# Models for the voice interview (defaults shown; unset = default):
# OPENAI_REALTIME_MODEL=gpt-realtime
# OPENAI_TRANSCRIPTION_MODEL=gpt-4o-mini-transcribe
# Signs per-interview access tokens. At least 32 random characters, e.g. `openssl rand -base64 48`.
# Rotating it invalidates every issued token.
INTERVIEW_TOKEN_SECRET=your_long_random_secret
# Comma-separated frontend origin(s) allowed by CORS, e.g. https://your-app.example.com
# (local dev defaults to http://localhost:3000; production blocks all browsers if unset).
ALLOWED_ORIGINS=https://your-frontend.example.com
# Reverse-proxy hops in front of the backend (1 on most PaaS hosts) so rate limits see real client IPs.
TRUST_PROXY=1
# Optional: raises GitHub's anonymous 60 requests/hour limit.
GITHUB_TOKEN=your_github_token
# Optional overrides (defaults shown): per-IP and global hourly caps, in-memory per instance.
# RATE_LIMIT_PRE_INTERVIEW_PER_IP_HOUR=10  RATE_LIMIT_INTERVIEWS_GLOBAL_HOUR=100
# RATE_LIMIT_SESSION_PER_IP_HOUR=30        RATE_LIMIT_SESSIONS_GLOBAL_HOUR=150
# RATE_LIMIT_READ_PER_IP_MINUTE=120
DATABASE_URL=your_database_url
```

Run the development server.

```bash
bun run dev
```

## Core Concepts

This project demonstrates practical implementation of:

* WebRTC
* SDP (Session Description Protocol)
* ICE (Interactive Connectivity Establishment)
* STUN and TURN
* OpenAI Realtime API
* WebSockets
* REST APIs
* Real-Time Audio Streaming
* Speech-to-Text
* Prompt Engineering


## Author

**Shashank S**


