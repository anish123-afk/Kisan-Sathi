---
description: Generate the daily morning routine advisory message for a farmer by combining irrigation, spraying, harvest, and sell skills with farmer_profiles and fertilizer_details from memory.db.
---

# Daily routine message

Use this skill when drafting the daily routine advisory message for a farmer.
Answer in the farmer's language (default simple Hindi) and use `farmer_profiles`
and `fertilizer_details` from the system prompt.

1. **Gather advice from all four skills:**
   - Load and follow `irrigation`, `spraying`, `harvest` (if available), and `sell`
     skills using the farmer's `location`, `crop`, `land_acres`,
     `crop_quantity_quintal`, `last_irrigated`, `last_sprayed`, `phi_days`, and
     `rain_free_hours`.
   - Never cross-question the farmer; use the saved database values and tool
     outputs directly.

2. **Format the message in this exact structure:**
   - **Greetings:** Short warm morning greeting with the farmer's `name` and `crop`.
   - **Irrigation suggestion:** 1–2 short lines from the `irrigation` skill.
   - **Spraying suggestion:** 1–2 short lines from the `spraying` skill.
   - **Harvesting suggestion:** 1–2 short lines from the `harvest` skill (or PHI/crop readiness status).
   - **Sell suggestion:** 1–2 short lines from the `sell` skill (nearest mandi, predicted price, transport cost, and net profit if `crop_quantity_quintal > 0`).

3. **Keep it concise and grounded.** Never invent numbers not returned by tools
   or saved in `memory.db`.
