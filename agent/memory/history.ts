import { defineMemory } from "eve/memory";
import { sqliteHistoryMemory } from "../lib/sqlite-memory";

export default defineMemory({
  namespace: "farmer-agent:history",
  description: "Search recent previous conversations linked to this thread in SQLite.",
  provider: sqliteHistoryMemory(undefined, { recallInMemorySlot: false }),
  scope(ctx) {
    const caller = ctx.session.auth.current;
    if (caller?.principalType !== "user") return null;
    return caller.principalId; // = threadId, verbatim
  },
});
