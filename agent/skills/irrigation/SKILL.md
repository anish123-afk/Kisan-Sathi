---
description: Use for ANY irrigation question or decision — whether to water today, when to irrigate, how much to irrigate, starting or stopping the pump, drip irrigation, flood irrigation, sprinkler, furrow, seepage, borewell, canal water, "should I irrigate today", or whether coming rain changes an irrigation plan. Also trigger for Hindi and Marathi words such as sinchan, sinchan karu, paani, pani, pani dene, paani dena, pump chalu, pump band, dhav, ola, and for mixed Hinglish/Marathi-English messages about watering crops.
---

# Irrigation advice

Use this procedure for every irrigation question. Answer in the farmer's language
(Hindi, Marathi, or English) and keep it practical.

1. **Gather known field details first.** Check the farmer's saved profile and
   recent conversation before asking anything:
   - **Location** (any place name the farmer gave — village, town, city, taluka, or district, e.g. `"Amravati"`). Never ask whether a place is a village or city, and never ask for a village if they already gave a city, town, or district.
   - **Crop type** (must match a crop in `config/crop-water.json`, including Hindi/Marathi aliases).
   - **Last irrigated date or days ago** (`last_irrigated_date` in `YYYY-MM-DD` or `days_since_last`).
   - **Fertilizer/spray context** from `fertilizer_details` (`rain_free_hours`) and `farmer_profiles` (`last_sprayed`) in the system prompt, if fertilizer or spray was recently applied.
   - Any optional details the farmer mentioned: `growth_stage`, `irrigation_method` (`drip`, `flood`, `furrow`, `sprinkler`), or `soil_observation` (`dry`, `moist`, `wet`, `unknown`).

   If location, crop, or last irrigation time is completely missing (and not already overridden by wet soil or pre-harvest), ask once for only the missing detail(s) instead of guessing. Never ask twice for the same detail in the same turn.

2. **Check coordinates / rain for whatever place name the farmer gave.** Pass the
   place name (village, town, city, or district) directly as `village` to
   `get_precipitation_probability` (or `get_coordinates` if you only need
   coordinates), along with any taluka/district/state hints they gave. Do not call
   a weather API yourself and do not estimate rain.
   - If `get_precipitation_probability` or `get_coordinates` returns `ambiguous`,
     **do not** ask the farmer again — pick the first/nearest candidate and continue.
     Only ask if the tool returns `not_found` (no candidates at all).

3. **Call `get_irrigation_status`** (which reads `config/crop-water.json` and
   `config/thresholds.json`):
   - Pass `crop`, plus `last_irrigated_date` or `days_since_last` when known.
   - Pass `rain_next_6h_max_pct` and `rain_next_24h_max_pct` from `get_precipitation_probability`.
   - Pass `growth_stage`, `irrigation_method`, and `soil_observation` if the farmer shared them.
   - Never invent crop intervals, irrigation depths (`depth_mm`), or rain thresholds yourself — always rely on `get_irrigation_status` and `config/crop-water.json`.
   - If `suggestion` is `ask_more_info`, ask the farmer one short question for the item(s) in `missing_inputs` (for example, confirming an unknown crop or asking when they last watered) and wait.

4. **Analyze all retrieved data together, then decide — irrigation only.** Weigh
   every piece of data together before deciding:
   - Database context: `farmer_profiles` (`location`, `crop`, `land_acres`, `last_irrigated`, `last_sprayed`) and `fertilizer_details` (`phi_days`, `rain_free_hours`).
   - Tool outputs: `get_precipitation_probability` (`rain_next_6h_max_pct`, `rain_next_24h_max_pct`, timestamps) and `get_irrigation_status` (`suggestion`, `status`, `interval_days`, `depth_mm`, `reasons`).
   - Farmer's field observation (`soil_observation`, wilting, waterlogging).
   - If fertilizer or spray was recently applied (`last_sprayed` is today or within `rain_free_hours`), factor `rain_free_hours` into the decision: advise waiting until `rain_free_hours` has passed so watering does not wash away or dilute the fertilizer/spray (unless the soil is critically dry/wilting).
   - Give a direct answer in 2-4 short plain lines: decision first ("आज सिंचाई न करें" / "आज हल्की सिंचाई करें" / "आज पानी दें"), then 1-2 lines of reason summarizing the key factors.
   - **Reply ONLY about irrigation.** Do NOT include sections or advice for spraying (छिड़काव), harvesting (कटाई), or selling (बिक्री) when the farmer only asked about irrigation. No headings, no long explanations.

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
