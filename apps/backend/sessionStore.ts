import { prisma } from "./db";
import { SUPPORTED_CONSENT_VERSIONS } from "./consent";
import { MAX_SESSIONS_PER_INTERVIEW, SESSION_COOLDOWN_MS, type SessionStore } from "./session";

export const prismaSessionStore: SessionStore = {
    async claim(id, now) {
        const { count } = await prisma.interview.updateMany({
            where: {
                id,
                status: { in: ["Pre", "InProgress"] },
                consentedAt: { not: null },
                consentVersion: { in: [...SUPPORTED_CONSENT_VERSIONS] },
                sessionCount: { lt: MAX_SESSIONS_PER_INTERVIEW },
                OR: [
                    { lastSessionAt: null },
                    { lastSessionAt: { lt: new Date(now.getTime() - SESSION_COOLDOWN_MS) } },
                ],
            },
            data: { status: "InProgress", sessionCount: { increment: 1 }, lastSessionAt: now },
        });
        return count === 1;
    },

    async release(id) {
        await prisma.interview.updateMany({
            where: { id, sessionCount: { gt: 0 } },
            data: { sessionCount: { decrement: 1 } },
        });
    },

    async find(id) {
        return prisma.interview.findUnique({
            where: { id },
            select: { status: true, sessionCount: true, lastSessionAt: true, consentedAt: true, consentVersion: true },
        });
    },
};
