import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";
import { userProfileMemory } from "../lib/user-profile-db";

export default defineMemory({
  namespace: "farmer-agent:user-profile",
  description: "Store and recall structured personal and farm details for each user's thread ID.",
  provider: userProfileMemory(),
  scope(ctx) {
    const principalId = ctx.session.auth.current?.principalId;
    if (typeof principalId === "string" && principalId.length > 0) {
      return principalId;
    }
    return byPrincipal(ctx);
  },
});
