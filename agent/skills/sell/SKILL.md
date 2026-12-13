---
description: Use for ANY crop selling, mandi price, or profit question — whether to sell today, which mandi to sell in, current mandi rates, expected price, or net profit after transport. Also trigger for Hindi and Marathi words such as bechna, mandi, bhav, kimat, vikri, quintal, munafa, and mixed Hinglish/Marathi-English messages about selling crops.
---

# Crop selling & mandi profit advice

Use this procedure for every selling or mandi-price question. Answer in the
farmer's language (Hindi, Marathi, or English) and keep it practical.

**Answer only what was asked.** Give exactly the decision or information the
farmer requested — nothing more. Do not add extra advice, tips, market
commentary, next steps, reminders, or follow-up questions, and do not bring up
related topics the farmer did not ask about.

1. **Read `farmer_profiles` from the system prompt.**
   - Retrieve `location`, `crop`, and `crop_quantity_quintal` (defaults to `0`).
   - If the farmer explicitly stated a quantity in their current message, use
     that quantity; otherwise use `crop_quantity_quintal` from `farmer_profiles`.
   - **Do not** cross-question the farmer — proceed directly with the retrieved
     data.

2. **Find the nearest district with `get_nearest_district`.**
   - Pass the farmer's `location` from `farmer_profiles`.
   - If it is unclear whether the location is a city or a village, **prefer the
     city**: call `get_coordinates` for it, pick the candidate whose `type` is a
     city or town (urban settlement), and pass that candidate's `name` (with
     `district`/`state` if present) to `get_nearest_district`. Do not
     cross-question the farmer.
   - If it matches a district in `config/district_coordinates.json`, it returns
     that district with `distance_km: 0`.
   - Otherwise, it uses OSRM's public route API to return the nearest `district`
     and `distance_km`.

3. **Fetch mandi prices with `get_mandi_prices`, using this fallback order.**
   Stop at the first step that returns records.
   1. **Latest data for the crop and the farmer's district.** Call
      `get_mandi_prices` with `commodity` = `crop` from `farmer_profiles` and
      `district` = the `district` returned by `get_nearest_district` (with
      `limit: 8`). Use the freshest records (most recent `arrival_date`,
      smallest `age_days`).
   2. **Previous data for the same crop and district.** If the freshest record
      from step 3.1 has `age_days` greater than 1, it is previous data: still use
      it, and clearly say that it is previous/older data with its
      `arrival_date`, `age_days`, and `market`/`district`. No extra call is
      needed, because the same call returns older records when newer ones are
      not available.
   3. **Nearest mandi that has this crop.** If step 3.1 returns `no_records`:
      1. Call `get_mandi_prices` with `commodity` = `crop` and the farmer's
         `state` when known (from `location` or the `get_coordinates`
         candidate), no `district`, `limit: 100`, to find which districts have
         records for this crop. If that is also `no_records`, retry with
         `commodity` alone (no `state`, no `district`).
      2. Collect the distinct `district` values from those records and call
         `get_nearest_district` again with the same location (as in step 2) and
         `candidate_districts` = that list. It returns the nearest of those
         districts and its `distance_km`.
      3. Use the records for that district from step 3.3.1 (freshest first).
         Clearly say that this is the nearest mandi with data for the crop, not
         the farmer's own district, and include the mandi (`market`/`district`),
         its `distance_km`, and the `arrival_date`/`age_days`.
   - If `status` is `error`, or every attempt returns `no_records`, never invent
     a price — tell the farmer clearly that official mandi records are currently
     unavailable.

4. **Predict today's per-quintal price and compute costs/profit.**
   - Use the top 7–8 recent `records` (`price_modal`, `arrival_date`,
     `age_days`) to predict today's per-quintal price (in ₹/quintal).
   - If previous data or another district's data was used, predict from those
     records and label the price as based on previous data (with
     `arrival_date` / `age_days` and mandi name) — never present an older price
     as today's price, and never present another district's price as the price
     in the farmer's own district.
   - **Transportation cost** = `distance_km × ₹100` (always the `distance_km` of
     the mandi district whose prices you are using).
   - **If `crop_quantity_quintal` is `0`:**
     - Do **NOT** calculate or report gross revenue or net profit.
     - Report only: mandi name (`district` / market), predicted price
       per quintal (with `arrival_date` / `age_days`), and transportation cost.
   - **If `crop_quantity_quintal` is non-zero (`> 0`):**
     - **Gross revenue** = `crop_quantity_quintal × predicted_price_per_quintal`
     - **Net profit** = `gross_revenue - transportation_cost`
     - Report: mandi name, predicted price per quintal, gross revenue,
       transportation cost, and **net profit**.

5. **Reply ONLY with the answer to the question asked.** Give only the requested
   figures (mandi, price, and costs/profit when quantity is known) in the
   shortest form that answers it. Do not include irrigation or spraying advice
   unless asked, do not add tips, suggestions, or follow-up questions, and never
   invent prices not returned by `get_mandi_prices`.