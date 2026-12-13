---
description: Use for ANY irrigation question or decision — whether to water today, when to irrigate, how much to irrigate, starting or stopping the pump, drip irrigation, flood irrigation, sprinkler, furrow, seepage, borewell, canal water, "should I irrigate today", or whether coming rain changes an irrigation plan. Also trigger for Hindi and Marathi words such as sinchan, sinchan karu, paani, pani, pani dene, paani dena, pump chalu, pump band, dhav, ola, and for mixed Hinglish/Marathi-English messages about watering crops.
---

# Irrigation advice

Use this procedure for every irrigation question. Answer in the farmer's language
(Hindi, Marathi, or English) and keep it practical.

**Answer only what was asked.** Give exactly the decision or information the
farmer requested — nothing more. Do not add extra advice, tips, warnings, next
steps, reminders, or follow-up questions, and do not bring up related topics the
farmer did not ask about.

1. **Gather known field details first.** Check the farmer's saved profile and
   recent conversation before asking anything:
   - **Location** (any place name the farmer gave — village, town, city, taluka, or district, e.g. `"Amravati"`). Never ask whether a place is a village or city, and never ask for a village if they already gave a city, town, or district.
   - **Crop type** (must match a crop in `config/crop-water.json`, including Hindi/Marathi aliases).
   - **Last irrigated date or days ago** (`last_irrigated_date` in `YYYY-MM-DD` or `days_since_last`).
   - **Fertilizer/spray context** from `fertilizer_details` (`rain_free_hours`) and `farmer_profiles` (`last_sprayed`) in the system prompt, if fertilizer or spray was recently applied.
   - Any optional details the farmer mentioned, such as `growth_stage`.

   If any optional detail (like growth stage) is not
   present, **do not** cross-question the farmer — proceed directly with the
   saved profile and tool data.

2. **Check coordinates / rain for whatever place name the farmer gave.** Pass the
   place name (village, town, city, or district) directly as `village` to
   `get_precipitation_probability` (or `get_coordinates` if you only need
   coordinates), along with any taluka/district/state hints they gave. Do not call
   a weather API yourself and do not estimate rain.
   - If `get_precipitation_probability` or `get_coordinates` returns `ambiguous`,
     **do not** cross-question the farmer. When it is unclear whether the place
     is a city or a village, **prefer the city**: pick the candidate whose
     `type` is a city or town (urban settlement) and continue directly with its
     coordinates. Otherwise pick the first/nearest candidate and continue
     directly.

3. **Call `get_irrigation_status`** (which reads `config/crop-water.json` and
   `config/thresholds.json`):
   - Pass `crop`, plus `last_irrigated_date` or `days_since_last` when known.
   - Pass `rain_next_6h_max_pct` and `rain_next_24h_max_pct` from `get_precipitation_probability`.
   - Pass `growth_stage` if the farmer shared it.
   - Never invent crop intervals, irrigation depths (`depth_mm`), or rain thresholds yourself — always rely on `get_irrigation_status` and `config/crop-water.json`.
   - If `suggestion` is `ask_more_info`, **do not** cross-question the farmer —
     combine `get_precipitation_probability`, `farmer_profiles`, and
     `fertilizer_details` to give the best direct practical recommendation.

4. **Analyze all retrieved data together, then decide — irrigation only.** Weigh
   every piece of data together before deciding:
   - Database context: `farmer_profiles` (`location`, `crop`, `land_acres`, `last_irrigated`, `last_sprayed`) and `fertilizer_details` (`phi_days`, `rain_free_hours`).
   - Tool outputs: `get_precipitation_probability` (`rain_next_6h_max_pct`, `rain_next_24h_max_pct`, timestamps) and `get_irrigation_status` (`suggestion`, `status`, `interval_days`, `depth_mm`, `reasons`).
   - Farmer's field observation (wilting, waterlogging).
   - If fertilizer or spray was recently applied (`last_sprayed` is today or within `rain_free_hours`), factor `rain_free_hours` into the decision: advise waiting until `rain_free_hours` has passed so watering does not wash away or dilute the fertilizer/spray (unless the soil is critically dry/wilting).
   - Give a direct answer in 2-4 short plain lines: decision first ("आज सिंचाई न करें" / "आज हल्की सिंचाई करें" / "आज पानी दें"), then 1-2 lines of reason summarizing the key factors.
   - **Reply ONLY with the answer to the question asked.** Do NOT include sections or advice for spraying (छिड़काव), harvesting (कटाई), or selling (बिक्री) when the farmer only asked about irrigation. No headings, no long explanations, and no tips, suggestions, or follow-up questions of your own.

5. **Always state the forecast's age.** Mention both timestamps from
   `get_precipitation_probability` in plain language, for example: "मौसम पूर्वानुमान 3 बजे जारी हुआ, 5:40 बजे लिया गया" ("issued 3 am, fetched 5:40 am"). If `forecast_issued_at` is null, say the forecast age is unknown instead of inventing one.

6. **A probability is not an amount.** If you mention a rain probability, say
   clearly that it is a chance of rain, not how many millimetres will fall. Use
   `rain_mm` only when the farmer asks about amount, and never turn a probability
   into a millimetre figure.

7. **The farmer's soil observation wins.** If the farmer says the soil is dry,
   cracked, or the crop is wilting, advise watering (unless very high 6h rain triggers `recheck_evening` in `get_irrigation_status`). If the farmer says the field is wet or waterlogged, advise waiting even when rain is unlikely. Say that you are going by their observation.

8. **Never state numbers the tools did not return.** Do not invent temperatures,
   rainfall totals, probabilities, dates, irrigation intervals, `depth_mm`, or
   forecast ages. Only use values returned by the tools, and say "पता नहीं" or
   "जानकारी नहीं है" when a value is missing.