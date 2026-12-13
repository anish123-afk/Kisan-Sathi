import { defineSchedule } from "eve/schedules";
import timeConfig from "../../config/time.json";
import { releaseDraftedMessages, timeToCron } from "../lib/routine-queue";

export default defineSchedule({
  cron: timeToCron(timeConfig.routine_checkup_sent),
  timezone: "Asia/Kolkata",
  async run() {
    releaseDraftedMessages("routine_checkup");
  },
});
