import { defineDynamic, defineInstructions } from "eve/instructions";
import { buildSystemContextForThread } from "../lib/sqlite-memory";
import { getUserProfile } from "../lib/user-profile-db";

export default defineDynamic(async (ctx) => {
  const threadId = ctx.session.auth.current?.principalId ?? "local-dev";
  const turnId = ctx.turn?.id ?? ctx.session.id;
  const cacheKey = `${threadId}:${turnId}`;

  const content = await ctx.memo(cacheKey, () => {
    const extraProfile = getUserProfile(threadId);
    return buildSystemContextForThread(threadId, turnId, extraProfile);
  });

  if (!content) return null;
  return defineInstructions({ role: "system", content });
});
