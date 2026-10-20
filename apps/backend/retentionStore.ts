import { prisma } from "./db";
import type { PurgeStore } from "./retention";

export const prismaPurgeStore: PurgeStore = {
    countExpired(cutoff) {
        return prisma.interview.count({ where: { createdAt: { lt: cutoff } } });
    },

    deleteExpiredBatch(cutoff, limit) {
        return prisma.$transaction(async (tx) => {
            const rows = await tx.interview.findMany({
                where: { createdAt: { lt: cutoff } },
                orderBy: { createdAt: "asc" },
                take: limit,
                select: { id: true },
            });
            const ids = rows.map((r) => r.id);
            if (ids.length === 0) return { interviews: 0, messages: 0 };
            // Messages first: the foreign key is ON DELETE RESTRICT.
            const messages = await tx.message.deleteMany({ where: { interviewId: { in: ids } } });
            // Re-check the cutoff so a row can never be removed by a stale selection.
            const interviews = await tx.interview.deleteMany({ where: { id: { in: ids }, createdAt: { lt: cutoff } } });
            return { interviews: interviews.count, messages: messages.count };
        });
    },
};
