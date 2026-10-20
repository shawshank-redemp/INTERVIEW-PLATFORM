import { prisma } from "./db";
import type { DeletionStore } from "./interviewDeletion";

export const prismaDeletionStore: DeletionStore = {
    deleteInterview(id) {
        return prisma.$transaction(async (tx) => {
            // Messages first: the foreign key is ON DELETE RESTRICT. deleteMany (not
            // delete) so a missing interview is a no-op instead of an error.
            const messages = await tx.message.deleteMany({ where: { interviewId: id } });
            const interviews = await tx.interview.deleteMany({ where: { id } });
            return { interviews: interviews.count, messages: messages.count };
        });
    },
};
