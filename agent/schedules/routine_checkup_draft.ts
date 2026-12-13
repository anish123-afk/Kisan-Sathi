import { defineSchedule } from "eve/schedules";
import timeConfig from "../../config/time.json";
import {
  CHECKUP_PROMPT_TEXT,
  hasDraftToday,
  listActiveThreads,
  saveDraftedMessage,
  setAwaitingCheckup,
  timeToCron,
} from "../lib/routine-queue";

const draftTime =
  (timeConfig as { routine_checkup_draft?: string; routine_checkup_sent: string })
    .routine_checkup_draft ?? timeConfig.routine_checkup_sent;

export default defineSchedule({
  cron: timeToCron(draftTime),
  timezone: "Asia/Kolkata",
  async run() {
    const threads = listActiveThreads();
    for (const { thread_id: threadId } of threads) {
      if (hasDraftToday(threadId, "routine_checkup")) continue;
      saveDraftedMessage(threadId, "routine_checkup", CHECKUP_PROMPT_TEXT);
      setAwaitingCheckup(threadId, true);
    }
  },
});
