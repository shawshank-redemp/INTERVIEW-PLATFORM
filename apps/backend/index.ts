import express from "express";
import { scrapeGitHub } from "./scraper/github";
import { preInterview } from "./preInterview";
import { errorHandler, sendInternalError } from "./errors";
import { describeError } from "./logging";
import { prisma } from "./db";
import { endAllLiveSessions, endLiveSessions, initSideband } from "./sideband";
import { deleteInterviewData } from "./interviewDeletion";
import { prismaDeletionStore } from "./deletionStore";
import { createSession } from "./session";
import { prismaSessionStore } from "./sessionStore";
import { createRealtimeCall, hangupRealtimeCall, loadRealtimeModels } from "./openai";
import { calculateResult } from "./result";
import { describeInterview, resolveResult } from "./evaluation";
import { finishInterview } from "./finish";
import { isUsableSecret, issueToken, requireInterviewToken } from "./token";
import { applySecurity, createLimiters, loadSecurityConfig } from "./security";
import { prismaEvaluationStore } from "./evaluationStore";
import { createReadiness } from "./health";
import { checkDatabase } from "./healthStore";
import { createShutdown, installProcessHandlers } from "./shutdown";

const app = express();

// Resolved once at startup so a bad model setting stops the server immediately (with the
// variable's name, not its value) instead of failing every candidate's call later.
const realtimeModels = loadRealtimeModels();

const securityConfig = loadSecurityConfig();
applySecurity(app, securityConfig);
const limit = createLimiters(securityConfig);

// Background evaluations started by requests; shutdown waits (briefly) for them.
const pendingWork = new Set<Promise<unknown>>();

// ================= HEALTH =================

const readiness = createReadiness({
  checkDatabase,
  isDraining: () => lifecycle.isDraining(),
  config: () => ({
    interviewTokenSecret: isUsableSecret(process.env.INTERVIEW_TOKEN_SECRET),
    openaiKey: !!process.env.OPENAI_KEY,
    allowedOrigins: securityConfig.allowedOrigins.length > 0,
  }),
});

// Liveness: the process is up. Touches nothing else.
app.get("/healthz", (_req, res) => {
  res.json({ status: "ok" });
});

// Readiness: database reachable with the expected schema, required config present.
// No AI provider is called and nothing secret is returned.
app.get("/readyz", async (_req, res) => {
  const { status, body } = await readiness();
  res.status(status).json(body);
});

// ================= PRE INTERVIEW =================

app.post("/api/v1/pre-interview", limit.preInterviewPerIp, limit.interviewsGlobal, async (req, res) => {
  const tokenSecret = process.env.INTERVIEW_TOKEN_SECRET;
  if (!isUsableSecret(tokenSecret)) {
    console.error("INTERVIEW_TOKEN_SECRET is missing or shorter than 32 characters");
    return res.status(503).json({ message: "Interview service is not available." });
  }
  const result = await preInterview(req.body, {
    tokenSecret,
    scrape: scrapeGitHub,
    createInterview: (githubMetadata, consent) =>
      prisma.interview.create({
        data: { githubMetadata, status: "Pre", consentedAt: consent.at, consentVersion: consent.version },
      }),
    issueToken,
  });
  if (result.retryAfterSeconds) res.set("Retry-After", String(result.retryAfterSeconds));
  res.status(result.status).json(result.body);
});

// ================= OPENAI SESSION =================

app.post("/api/v1/session/:interviewId", limit.sessionPerIp, requireInterviewToken(), limit.sessionsGlobal, async (req, res) => {
  try {
    const apiKey = process.env.OPENAI_KEY;
    const result = await createSession(req.params.interviewId, req.body, {
      store: prismaSessionStore,
      apiKeyConfigured: !!apiKey,
      createCall: (sdp) => createRealtimeCall(sdp, req.params.interviewId, { apiKey: apiKey!, models: realtimeModels }),
      hangup: (callId) => hangupRealtimeCall(callId, { apiKey: apiKey! }),
      startSideband: (callId) => initSideband(callId, req.params.interviewId),
    });

    if (result.ok) return res.type("application/sdp").send(result.sdp);

    if (result.retryAfterSeconds) res.set("Retry-After", String(result.retryAfterSeconds));
    res.status(result.status).json({ error: result.error, message: result.message });
  } catch (err) {
    // Unexpected failure (e.g. database): log the type only, never details or secrets.
    console.error(`Session creation failed: ${describeError(err)}`);
    sendInternalError(res);
  }
});

// ================= RESULT / FINISH =================

const loadInterview = (id: string) =>
  prisma.interview.findFirst({
    where: { id },
    include: {
      // Deterministic chronological order; id breaks any createdAt tie.
      conversations: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
    },
  });

// Read-only: never starts an evaluation, so prefetchers, retries and stray
// requests can't finalize an interview.
app.get("/api/v1/result/:interviewId", limit.readPerIp, requireInterviewToken(), async (req, res) => {
  const interview = await loadInterview(req.params.interviewId);
  if (!interview) return res.status(404).json({ message: "Interview not found" });
  res.json(describeInterview(interview));
});

// The one place an evaluation can start. Idempotent; never waits for the evaluation model
// (the evaluation runs after the response — see evaluation.ts).
app.post("/api/v1/interview/:interviewId/finish", limit.readPerIp, requireInterviewToken(), async (req, res) => {
  const response = await finishInterview(req.params.interviewId, {
    load: loadInterview,
    resolve: async (interview) => {
      const result = await resolveResult(interview, { store: prismaEvaluationStore, evaluate: calculateResult });
      if (result.background) {
        const tracked = result.background.finally(() => pendingWork.delete(tracked));
        pendingWork.add(tracked);
      }
      return result;
    },
  });
  if (!response) return res.status(404).json({ message: "Interview not found" });
  res.json(response);
});

// Irreversible hard delete, authorised by the interview token. Idempotent: it answers
// 204 whether or not anything was left to delete, so it reveals nothing about other
// interviews (a token is only ever valid for its own id).
app.delete("/api/v1/interview/:interviewId", limit.deletePerIp, requireInterviewToken(), async (req, res) => {
  const apiKey = process.env.OPENAI_KEY;
  await deleteInterviewData(req.params.interviewId, {
    store: prismaDeletionStore,
    endLiveSessions,
    hangup: (callId) => hangupRealtimeCall(callId, { apiKey: apiKey ?? "" }),
  });
  res.status(204).end();
});

// ================= START SERVER =================
const PORT = process.env.PORT || 3001;

app.use(errorHandler); // keep last: after every route

if (securityConfig.production && securityConfig.allowedOrigins.length === 0) {
  console.warn("ALLOWED_ORIGINS is not set: browsers on other origins (your frontend) will be blocked by CORS");
}

const server = app.listen(PORT, () => {
  console.log(`🚀 Backend running on port ${PORT}`);
  console.log(`Models: realtime=${realtimeModels.realtime} transcription=${realtimeModels.transcription}`);
});

const lifecycle = createShutdown({
  server,
  endAllLiveSessions,
  hangup: (callId) => hangupRealtimeCall(callId, { apiKey: process.env.OPENAI_KEY ?? "" }),
  pendingWork: () => [...pendingWork],
  disconnect: () => prisma.$disconnect(),
});
installProcessHandlers(lifecycle.shutdown);
