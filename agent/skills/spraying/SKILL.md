---
description: Use for ANY spraying question or decision — whether to spray pesticide, fungicide, or foliar fertilizer today, when to spray, wind speed for spraying, rain-free hours after spray, PHI (pre-harvest interval), or gap since last spray. Also trigger for Hindi and Marathi words such as chidkav, chidkaav, dawai, dawa, khad, favarni, phavarni, and mixed Hinglish/Marathi-English messages about spraying crops.
---

# Spraying advice

Use this procedure for every spraying question. Answer in the farmer's language
(Hindi, Marathi, or English) and keep it practical.

1. **Read saved profile and fertilizer details first.** Check `farmer_profiles`
   (`location`, `crop`, `last_irrigated`, `last_sprayed`) and
   `fertilizer_details` (`phi_days`, `rain_free_hours`) in the system prompt
   before asking anything. If `location` is missing, ask once for the place name.

2. **Enforce the 7-day minimum gap between sprays.** Compare today's date with
   `last_sprayed` from `farmer_profiles`. If fewer than 7 days have passed
   since `last_sprayed`, advise **not** to spray today ("आज छिड़काव न करें") and
   clearly state how many days remain until the 7-day gap is complete.

3. **Call `get_coordinates`** with the farmer's `location` from `farmer_profiles`
   to get `(lat, lon)`.
   - If `status` is `ambiguous`, **do not** ask the farmer again — pick the
     first/nearest candidate's `(lat, lon)` and continue. Only ask if `status`
     is `not_found` (no candidates at all).

4. **Check rain probability and forecast time.** Call `get_precipitation_probability`
   with the farmer's `location` (and `get_irrigation_status` if irrigation timing
   or soil moisture is relevant). Compare the rain forecast against
   `rain_free_hours` from `fertilizer_details` and note `phi_days` and
   `last_irrigated` when relevant.

5. **Call `get_wind_speed`** with `(lat, lon)` from `get_coordinates` to check
   the wind speed forecast (`wind_next_6h_max_kmh`, `wind_next_24h_max_kmh`,
   `high_wind_warning`). If wind is high (`>= 15 km/h`), advise waiting to avoid
   spray drift.

6. **Analyze all retrieved data together, then decide — spraying only.** Weigh
   every piece of data together before deciding:
   - Database context: `farmer_profiles` (`location`, `crop`, `land_acres`, `last_irrigated`, `last_sprayed`) and `fertilizer_details` (`phi_days`, `rain_free_hours`).
   - Tool outputs: `get_coordinates`, `get_precipitation_probability` (`rain_next_6h_max_pct`, `rain_next_24h_max_pct`, `forecast_issued_at`, `fetched_at`), `get_wind_speed` (`wind_next_6h_max_kmh`, `wind_next_24h_max_kmh`, `high_wind_warning`), and `get_irrigation_status` (if relevant).
   - Give a direct answer in 2-4 short plain lines: decision first ("आज छिड़काव न करें" / "आज छिड़काव कर सकते हैं"), then 1-2 lines of reason summarizing the 7-day spray gap, rain chance vs `rain_free_hours`, wind speed, `phi_days`, and forecast timestamps.
   - **Reply ONLY about spraying.** Do NOT include sections or advice for
     irrigation (सिंचाई), harvesting (कटाई), or selling (बिक्री) unless asked.
   - **Never invent numbers** not returned by the tools or saved in the database.
