import BACKEND_URL from "@/lib/config";
import axios from "axios";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { clearInterviewToken, getInterviewToken } from "@/lib/interviewToken";
import {
    AlertTriangle,
    Bot,
    CalendarDays,
    Check,
    Lightbulb,
    Loader2,
    Sparkles,
    Trash2,
    Target,
    User,
} from "lucide-react";
import { Button } from "./button";
import { cn } from "@/lib/utils";

interface CategoryScores {
    technicalKnowledge: number;
    projectUnderstanding: number;
    problemSolving: number;
    communication: number;
    confidence: number;
}

interface StructuredFeedback {
    summary: string;
    categories: CategoryScores;
    strengths: string[];
    areasForImprovement: string[];
    learningRecommendations: string[];
    feedbackSections: {
        technicalFeedback: string;
        communicationFeedback: string;
        overallVerdict: string;
    };
}

interface ResultData {
    transcript: { type: "Assistant" | "User"; content: string; createdAt: string }[];
    score: number;
    feedback: string | null;
    status: "Done" | "InProgress" | "Pre" | "Evaluating" | "Incomplete" | "Failed";
}

const CATEGORY_LABELS: Record<keyof CategoryScores, string> = {
    technicalKnowledge: "Technical Knowledge",
    projectUnderstanding: "Project Understanding",
    problemSolving: "Problem Solving",
    communication: "Communication",
    confidence: "Confidence",
};

// The `feedback` column stores a JSON-encoded structured report. Older records
// (evaluated before this shape existed) stored a plain paragraph instead — fall
// back to rendering that as-is rather than breaking the page.
function parseStructuredFeedback(raw: string | null): StructuredFeedback | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && parsed.categories && parsed.feedbackSections) {
            return parsed as StructuredFeedback;
        }
        return null;
    } catch {
        return null;
    }
}

function ScoreRing({ score }: { score: number }) {
    const clamped = Math.max(0, Math.min(10, score));
    const radius = 68;
    const circumference = 2 * Math.PI * radius;
    const offset = circumference * (1 - clamped / 10);

    return (
        <div className="relative grid size-44 shrink-0 place-items-center">
            <svg width="176" height="176" viewBox="0 0 176 176" className="-rotate-90">
                <circle cx="88" cy="88" r={radius} fill="none" stroke="#EDE9F5" strokeWidth="12" />
                <circle
                    cx="88"
                    cy="88"
                    r={radius}
                    fill="none"
                    stroke="#6E6390"
                    strokeWidth="12"
                    strokeLinecap="round"
                    strokeDasharray={circumference}
                    strokeDashoffset={offset}
                    style={{ transition: "stroke-dashoffset 1s ease-out" }}
                />
            </svg>
            <div className="absolute flex flex-col items-center">
                <span className="text-4xl font-semibold tracking-tight text-stone-900">{clamped}</span>
                <span className="text-xs text-stone-400">out of 10</span>
            </div>
        </div>
    );
}

function CategoryBar({ label, value }: { label: string; value: number }) {
    const pct = (Math.max(0, Math.min(10, value)) / 10) * 100;
    return (
        <div>
            <div className="flex items-baseline justify-between">
                <span className="text-sm font-medium text-stone-700">{label}</span>
                <span className="text-sm text-stone-400">{value}/10</span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-stone-100">
                <div
                    className="h-full rounded-full bg-[#6E6390] transition-[width] duration-700 ease-out"
                    style={{ width: `${pct}%` }}
                />
            </div>
        </div>
    );
}

const CARD = "rounded-2xl border border-stone-200 bg-white shadow-[0_1px_2px_rgba(41,37,36,0.04),0_12px_32px_-16px_rgba(41,37,36,0.08)]";

export function Result() {
    const { interviewId } = useParams();
    const navigate = useNavigate();
    const [result, setResult] = useState<ResultData>({
        score: 0,
        feedback: "",
        transcript: [],
        status: "Pre",
    });

    const [unauthorized, setUnauthorized] = useState(false);
    const [confirmingDelete, setConfirmingDelete] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [deleteError, setDeleteError] = useState<string | null>(null);
    const [deleted, setDeleted] = useState(false);
    const deletedRef = useRef(false); // stops polling from reporting the deleted interview as an error

    useEffect(() => {
        const token = getInterviewToken(interviewId);
        if (!token) {
            setUnauthorized(true);
            return;
        }
        const auth = { headers: { Authorization: `Bearer ${token}` } };
        let status: ResultData["status"] = "Pre";
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const poll = async () => {
            try {
                // Finishing is idempotent: keep asking until the interview has left
                // Pre/InProgress (the server starts the evaluation), then just read.
                const response =
                    status === "Pre" || status === "InProgress"
                        ? await axios.post(`${BACKEND_URL}/api/v1/interview/${interviewId}/finish`, null, auth)
                        : await axios.get(`${BACKEND_URL}/api/v1/result/${interviewId}`, auth);
                if (cancelled) return;
                status = response.data.status;
                setResult(response.data);
            } catch (err) {
                const code = axios.isAxiosError(err) ? err.response?.status : undefined;
                if (code === 401 || code === 403 || code === 404) {
                    if (!cancelled && !deletedRef.current) setUnauthorized(true);
                    return "stop" as const;
                }
                // transient error: keep polling
            }
        };

        const tick = async () => {
            const outcome = await poll();
            if (cancelled || deletedRef.current || outcome === "stop") return;
            if (status === "Done" || status === "Incomplete" || status === "Failed") return;
            timer = setTimeout(tick, 5000);
        };
        tick();

        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [interviewId]);

    async function deleteMyData() {
        const token = getInterviewToken(interviewId);
        if (!token || !interviewId) return;
        setDeleting(true);
        setDeleteError(null);
        try {
            await axios.delete(`${BACKEND_URL}/api/v1/interview/${interviewId}`, {
                headers: { Authorization: `Bearer ${token}` },
            });
            deletedRef.current = true;
            clearInterviewToken(interviewId);
            setDeleted(true);
        } catch (err) {
            const code = axios.isAxiosError(err) ? err.response?.status : undefined;
            setDeleteError(
                code === 429
                    ? "Too many deletion requests. Please wait a while and try again."
                    : code === 401
                      ? "This link is invalid or has expired, so the deletion could not be authorised."
                      : "We couldn't delete your data right now. Please try again.",
            );
        } finally {
            setDeleting(false);
        }
    }

    const incomplete = result.status === "Incomplete";
    const failed = result.status === "Failed";
    const ready = result.status === "Done";
    const structured = ready ? parseStructuredFeedback(result.feedback) : null;

    const completedDate =
        result.transcript.length > 0
            ? new Date(
                  Math.max(...result.transcript.map((m) => new Date(m.createdAt).getTime())),
              ).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })
            : null;

    if (deleted) {
        return (
            <main className="min-h-screen w-full bg-[#FAF8F5] text-stone-800">
                <div className="mx-auto w-full max-w-3xl px-6 py-16 sm:py-20">
                    <div className={cn(CARD, "flex flex-col items-center gap-4 py-20 text-center")}>
                        <span className="grid size-12 place-items-center rounded-full bg-[#E7F0E9] text-[#5B7B62]">
                            <Check className="size-5" />
                        </span>
                        <div>
                            <p className="font-serif text-xl text-stone-900">Your data was deleted</p>
                            <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-stone-500">
                                Your transcript, score and feedback were removed from our database. Logs kept by OpenAI
                                and backups of our database follow their own retention periods and aren't affected.
                            </p>
                        </div>
                        <Button
                            onClick={() => navigate("/")}
                            className="mt-2 rounded-xl bg-[#5D5980] text-white hover:bg-[#4E4B6E]"
                        >
                            Start New Interview
                        </Button>
                    </div>
                </div>
            </main>
        );
    }

    return (
        <main className="min-h-screen w-full bg-[#FAF8F5] text-stone-800">
            <div className="mx-auto w-full max-w-3xl px-6 py-16 sm:py-20">
                {/* Header */}
                <header className="mb-12 flex flex-wrap items-start justify-between gap-4">
                    <div>
                        <h1 className="font-serif text-3xl font-normal tracking-tight text-stone-900">
                            Interview Report
                        </h1>
                        {completedDate && (
                            <p className="mt-1.5 flex items-center gap-1.5 text-sm text-stone-400">
                                <CalendarDays className="size-3.5" />
                                Completed {completedDate}
                            </p>
                        )}
                    </div>
                    <Button
                        variant="outline"
                        onClick={() => navigate("/")}
                        className="rounded-xl border-stone-200 text-stone-700 hover:bg-stone-50"
                    >
                        Start New Interview
                    </Button>
                </header>

                {!ready && !incomplete && !failed && !unauthorized && (
                    <div className={cn(CARD, "flex flex-col items-center justify-center gap-4 py-24 text-center")}>
                        <Loader2 className="size-6 animate-spin text-stone-300" />
                        <div>
                            <p className="font-medium text-stone-800">Analyzing your interview…</p>
                            <p className="mt-1 text-sm text-stone-400">This usually takes a few seconds.</p>
                        </div>
                    </div>
                )}

                {unauthorized && (
                    <div className={cn(CARD, "flex flex-col items-center gap-4 py-20 text-center")}>
                        <span className="grid size-12 place-items-center rounded-full bg-[#FBF3E7] text-[#A97C3D]">
                            <AlertTriangle className="size-5" />
                        </span>
                        <div>
                            <p className="font-serif text-xl text-stone-900">Link Not Valid</p>
                            <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-stone-500">
                                This report link is missing, invalid or has expired. Open the original link you were given.
                            </p>
                        </div>
                    </div>
                )}

                {failed && (
                    <div className={cn(CARD, "flex flex-col items-center gap-4 py-20 text-center")}>
                        <span className="grid size-12 place-items-center rounded-full bg-[#FBF3E7] text-[#A97C3D]">
                            <AlertTriangle className="size-5" />
                        </span>
                        <div>
                            <p className="font-serif text-xl text-stone-900">Evaluation Unavailable</p>
                            <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-stone-500">
                                We couldn't generate your evaluation. Please try again later.
                            </p>
                        </div>
                    </div>
                )}

                {incomplete && (
                    <div className={cn(CARD, "flex flex-col items-center gap-4 py-20 text-center")}>
                        <span className="grid size-12 place-items-center rounded-full bg-[#FBF3E7] text-[#A97C3D]">
                            <AlertTriangle className="size-5" />
                        </span>
                        <div>
                            <p className="font-serif text-xl text-stone-900">Interview Incomplete</p>
                            <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-stone-500">
                                There wasn't enough interview data to generate an evaluation.
                            </p>
                        </div>
                        <Button
                            onClick={() => navigate("/")}
                            className="mt-2 rounded-xl bg-[#5D5980] text-white hover:bg-[#4E4B6E]"
                        >
                            Start New Interview
                        </Button>
                    </div>
                )}

                {ready && (
                    <div className="flex flex-col gap-6">
                        {/* Overall Performance */}
                        <section className={cn(CARD, "flex flex-col items-center gap-6 p-8 text-center sm:p-10")}>
                            <span className="text-xs font-medium uppercase tracking-wide text-stone-400">
                                Overall Score
                            </span>
                            <ScoreRing score={result.score} />
                            {structured?.summary && (
                                <p className="max-w-md text-sm leading-relaxed text-stone-500">
                                    {structured.summary}
                                </p>
                            )}
                        </section>

                        {/* Performance Breakdown */}
                        {structured && (
                            <section className={cn(CARD, "p-8 sm:p-10")}>
                                <h2 className="mb-6 text-sm font-medium uppercase tracking-wide text-stone-400">
                                    Performance Breakdown
                                </h2>
                                <div className="grid grid-cols-1 gap-x-10 gap-y-6 sm:grid-cols-2">
                                    {(Object.keys(CATEGORY_LABELS) as (keyof CategoryScores)[]).map((key) => (
                                        <CategoryBar
                                            key={key}
                                            label={CATEGORY_LABELS[key]}
                                            value={structured.categories[key]}
                                        />
                                    ))}
                                </div>
                            </section>
                        )}

                        {/* Strengths + Areas for Improvement */}
                        {structured && (
                            <section className="grid grid-cols-1 gap-6 sm:grid-cols-2">
                                <div className={cn(CARD, "p-6 sm:p-8")}>
                                    <h2 className="mb-4 text-sm font-medium uppercase tracking-wide text-stone-400">
                                        Strengths
                                    </h2>
                                    <ul className="flex flex-col gap-3">
                                        {structured.strengths.map((s, i) => (
                                            <li
                                                key={i}
                                                className="flex items-start gap-2.5 text-sm leading-relaxed text-stone-700"
                                            >
                                                <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-[#EAF1EA] text-[#5B7B62]">
                                                    <Check className="size-3" strokeWidth={2.5} />
                                                </span>
                                                {s}
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                                <div className={cn(CARD, "p-6 sm:p-8")}>
                                    <h2 className="mb-4 text-sm font-medium uppercase tracking-wide text-stone-400">
                                        Areas for Improvement
                                    </h2>
                                    <ul className="flex flex-col gap-3">
                                        {structured.areasForImprovement.map((a, i) => (
                                            <li
                                                key={i}
                                                className="flex items-start gap-2.5 text-sm leading-relaxed text-stone-700"
                                            >
                                                <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-[#F1EEF9] text-[#6E6390]">
                                                    <Target className="size-3" strokeWidth={2.5} />
                                                </span>
                                                {a}
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            </section>
                        )}

                        {/* Personalized Learning Recommendations */}
                        {structured && structured.learningRecommendations.length > 0 && (
                            <section className={cn(CARD, "p-6 sm:p-8")}>
                                <h2 className="mb-4 flex items-center gap-2 text-sm font-medium uppercase tracking-wide text-stone-400">
                                    <Lightbulb className="size-3.5" />
                                    Personalized Learning Recommendations
                                </h2>
                                <div className="flex flex-wrap gap-2">
                                    {structured.learningRecommendations.map((topic, i) => (
                                        <span
                                            key={i}
                                            className="rounded-full border border-[#E3DEF3] bg-[#F1EEF9] px-3.5 py-1.5 text-sm font-medium text-[#6E6390]"
                                        >
                                            {topic}
                                        </span>
                                    ))}
                                </div>
                            </section>
                        )}

                        {/* AI Feedback */}
                        <section className={cn(CARD, "p-8 sm:p-10")}>
                            <h2 className="mb-6 flex items-center gap-2 text-sm font-medium uppercase tracking-wide text-stone-400">
                                <Sparkles className="size-3.5 text-[#8A81AD]" />
                                AI Feedback
                            </h2>
                            {structured ? (
                                <div className="flex flex-col gap-6">
                                    <div>
                                        <h3 className="mb-1.5 text-sm font-medium text-stone-800">
                                            Technical Feedback
                                        </h3>
                                        <p className="text-sm leading-relaxed text-stone-500">
                                            {structured.feedbackSections.technicalFeedback}
                                        </p>
                                    </div>
                                    <div>
                                        <h3 className="mb-1.5 text-sm font-medium text-stone-800">
                                            Communication Feedback
                                        </h3>
                                        <p className="text-sm leading-relaxed text-stone-500">
                                            {structured.feedbackSections.communicationFeedback}
                                        </p>
                                    </div>
                                    <div>
                                        <h3 className="mb-1.5 text-sm font-medium text-stone-800">
                                            Overall Verdict
                                        </h3>
                                        <p className="text-sm leading-relaxed text-stone-500">
                                            {structured.feedbackSections.overallVerdict}
                                        </p>
                                    </div>
                                </div>
                            ) : (
                                <p className="whitespace-pre-wrap text-sm leading-relaxed text-stone-500">
                                    {result.feedback}
                                </p>
                            )}
                        </section>

                        {/* Conversation Transcript */}
                        <section>
                            <h2 className="mb-4 text-sm font-medium uppercase tracking-wide text-stone-400">
                                Conversation Transcript
                            </h2>
                            <div className={cn(CARD, "flex flex-col gap-5 p-6 sm:p-8")}>
                                {result.transcript.length === 0 && (
                                    <p className="text-sm text-stone-400">
                                        No messages were recorded for this interview.
                                    </p>
                                )}
                                {result.transcript.map((m, i) => {
                                    const isAi = m.type === "Assistant";
                                    return (
                                        <div
                                            key={i}
                                            className={cn("flex gap-3", isAi ? "justify-start" : "flex-row-reverse")}
                                        >
                                            <div
                                                className={cn(
                                                    "grid size-8 shrink-0 place-items-center rounded-full",
                                                    isAi
                                                        ? "bg-[#F1EEF9] text-[#6E6390]"
                                                        : "bg-[#EAF1EA] text-[#5B7B62]",
                                                )}
                                            >
                                                {isAi ? <Bot className="size-4" /> : <User className="size-4" />}
                                            </div>
                                            <div
                                                className={cn(
                                                    "flex max-w-[75%] flex-col gap-1",
                                                    isAi ? "items-start" : "items-end",
                                                )}
                                            >
                                                <span className="text-xs font-medium text-stone-400">
                                                    {isAi ? "Interviewer" : "Candidate"}
                                                </span>
                                                <div
                                                    className={cn(
                                                        "rounded-2xl px-4 py-2.5 text-sm leading-relaxed",
                                                        isAi
                                                            ? "rounded-tl-sm bg-stone-50 text-stone-700"
                                                            : "rounded-tr-sm bg-[#5D5980] text-white",
                                                    )}
                                                >
                                                    {m.content}
                                                </div>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </section>
                    </div>
                )}

                {!unauthorized && (
                    <section className="mt-12 border-t border-stone-200 pt-6 text-center">
                        {!confirmingDelete ? (
                            <>
                                <Button
                                    variant="outline"
                                    onClick={() => setConfirmingDelete(true)}
                                    className="gap-2 rounded-xl border-stone-200 text-stone-600 hover:bg-stone-50"
                                >
                                    <Trash2 className="size-4" />
                                    Delete my data
                                </Button>
                                <p className="mt-2 text-xs text-stone-400">
                                    Permanently remove your transcript, score and feedback from our database.
                                </p>
                            </>
                        ) : (
                            <div className="mx-auto max-w-md rounded-2xl border border-[#E8C9C4] bg-[#FDF4F2] p-5 text-left">
                                <p className="text-sm font-medium text-stone-900">Delete your data permanently?</p>
                                <p className="mt-2 text-xs leading-relaxed text-stone-600">
                                    This cannot be undone. Your transcript, score and feedback will be removed and you
                                    won't be able to view this report again. Logs kept by OpenAI and backups of our
                                    database follow their own retention periods and are not removed by this.
                                </p>
                                {deleteError && <p className="mt-3 text-xs text-[#A4473B]">{deleteError}</p>}
                                <div className="mt-4 flex gap-2">
                                    <Button
                                        disabled={deleting}
                                        onClick={deleteMyData}
                                        className="rounded-xl bg-[#A4473B] text-white hover:bg-[#8E3C31]"
                                    >
                                        {deleting ? "Deleting…" : "Yes, delete permanently"}
                                    </Button>
                                    <Button
                                        variant="outline"
                                        disabled={deleting}
                                        onClick={() => {
                                            setConfirmingDelete(false);
                                            setDeleteError(null);
                                        }}
                                        className="rounded-xl border-stone-200"
                                    >
                                        Cancel
                                    </Button>
                                </div>
                            </div>
                        )}
                    </section>
                )}
            </div>
        </main>
    );
}
