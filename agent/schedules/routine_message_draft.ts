import { defineSchedule } from "eve/schedules";
import timeConfig from "../../config/time.json";
import threadsChannel from "../channels/threads";
import { listActiveThreads, saveDraftedMessage, timeToCron } from "../lib/routine-queue";

export default defineSchedule({
  cron: timeToCron(timeConfig.routine_message_draft),
  timezone: "Asia/Kolkata",
  async run({ to }) {
    const threads = listActiveThreads();
    for (const { thread_id: threadId } of threads) {
      const delivery = await to(threadsChannel, { threadId }).send(
        "Use the routine-message skill to draft today's routine advisory message.",
        {
          auth: {
            authenticator: "thread",
            principalType: "user",
            principalId: threadId,
            attributes: {},
          },
        },
      );
      const result = await delivery.result();
      if (result.status === "completed" && result.reply?.trim()) {
        saveDraftedMessage(threadId, "routine_message", result.reply.trim());
      }
    }
  },
});
