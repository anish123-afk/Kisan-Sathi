---
description: Evening routine check-up workflow to ask farmers what they did in the field today, update last_irrigated or last_sprayed in farmer_profiles, and send a thank-you reply.
---

# Routine check-up

This workflow is handled deterministically without LLM calls:
1. At `routine_checkup_draft` / `routine_checkup_sent`, a hardcoded check-up message is sent to every farmer in `active_threads` asking what they did in the field today.
2. When the farmer replies:
   - If they mention rain or irrigation, `farmer_profiles.last_irrigated` is updated to today's date (`YYYY-MM-DD`, `Asia/Kolkata`).
   - If they mention spraying or fertilizer, `farmer_profiles.last_sprayed` is updated to today's date (`YYYY-MM-DD`, `Asia/Kolkata`).
3. A hardcoded thank-you message is sent back asking if they need any further help.
