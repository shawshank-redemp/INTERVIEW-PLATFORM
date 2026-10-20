# AI Interview Platform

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

See [../../DEPLOYMENT.md](../../DEPLOYMENT.md) for the deployment checklist, environment variables, migrations and health checks.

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

## Future Improvements

* Ephemeral token authentication
* Resume-based interview generation
* Coding interview support
* Multi-language interviews
* Authentication and user management
* Interview analytics dashboard

## Author

**Shashank S**

Computer Science Engineering Student with interests in Artificial Intelligence, Distributed Systems, Full-Stack Development, and Real-Time Communication.
