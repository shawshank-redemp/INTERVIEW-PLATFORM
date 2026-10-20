import { prisma } from "./db";
import { EVALUATION_LEASE_MS, EVALUATION_MAX_ATTEMPTS, type EvaluationStore } from "./evaluation";

// Each method is one UPDATE ... WHERE, which Postgres applies atomically.
export const prismaEvaluationStore: EvaluationStore = {
    async claim(id, observedAttempts, now) {
        const leaseCutoff = new Date(now.getTime() - EVALUATION_LEASE_MS);
        const { count } = await prisma.interview.updateMany({
            where: {
                id,
                evaluationAttempts: observedAttempts, // compare-and-swap
                AND: [{ evaluationAttempts: { lt: EVALUATION_MAX_ATTEMPTS } }],
                OR: [
                    { status: { in: ["Pre", "InProgress"] } },
                    { status: "Evaluating", evaluationStartedAt: { lt: leaseCutoff } },
                ],
            },
            data: { status: "Evaluating", evaluationStartedAt: now, evaluationAttempts: { increment: 1 } },
        });
        return count === 1 ? now : null;
    },

    async complete(id, token, result) {
        const { count } = await prisma.interview.updateMany({
            where: { id, status: "Evaluating", evaluationStartedAt: token },
            data: { status: "Done", score: result.score, feedback: result.feedback },
        });
        return count === 1;
    },

    async fail(id, token) {
        const { count } = await prisma.interview.updateMany({
            where: { id, status: "Evaluating", evaluationStartedAt: token },
            data: { status: "Failed" },
        });
        return count === 1;
    },

    async failIfExhausted(id, now) {
        const { count } = await prisma.interview.updateMany({
            where: {
                id,
                status: "Evaluating",
                evaluationAttempts: { gte: EVALUATION_MAX_ATTEMPTS },
                evaluationStartedAt: { lt: new Date(now.getTime() - EVALUATION_LEASE_MS) },
            },
            data: { status: "Failed" },
        });
        return count === 1;
    },

    async markIncomplete(id) {
        await prisma.interview.updateMany({
            where: { id, status: { in: ["Pre", "InProgress"] } },
            data: { status: "Done", feedback: null, score: 0 },
        });
    },
};
