---
description: Use for ANY harvesting question — whether to harvest today, when to harvest, is the crop ready to be harvested, can I pick or cut the crop after spraying, how many days to wait before harvest, or whether harvesting now is worth it at today's mandi price. Also trigger for Hindi and Marathi words such as katai, kataai, tudai, fasal katna, harvest, kapni, kadhni, todni, tod, and for mixed Hinglish/Marathi-English messages about harvesting crops.
---

# Harvest advice

Use this procedure for every harvest question. Answer in the farmer's language
(Hindi, Marathi, or English) and keep it practical. The farmer decides; you advise.

**Priority order.** (1) PHI days and the last spray date — highest weight, a
safety rule. (2) The mandi price for the farmer's crop and location. (3) The
days-before-harvest / irrigation information from `config/crop-water.json` —
optional, advisory only.

**Answer only what was asked.** Give exactly the harvest decision requested.
Do not add irrigation, spraying, or selling advice, tips, or follow-up
questions.

1. **Read `farmer_profiles` and `fertilizer_details` from the system prompt.**
   - From `farmer_profiles` retrieve `location`, `crop`, `last_irrigated`,
     `last_sprayed`, and **every spray record available** (the full spray
     history, not only the last one). Also retrieve `crop_quantity_quintal` if
     present.
   - From `fertilizer_details` retrieve `phi_days` for each product that was
     sprayed.
   - Use today's date in Asia/Kolkata from the system prompt. If it is not
     available, use `today` returned by `get_irrigation_status`. Never guess
     today's date.
   - **Do not** cross-question the farmer — proceed directly with the retrieved
     data.

2. **Work out the PHI (pre-harvest interval) — the main factor.** Do the date
   arithmetic carefully, one date at a time, and never estimate it:
   1. For each spray record: `safe_date = spray_date + phi_days` (using the
      `phi_days` of that product).
   2. `earliest_safe_harvest_date` = the **latest** `safe_date` across all spray
      records.
   3. `days_since_last_spray = today − last spray date`.
   4. The PHI is satisfied only if `today` is on or after
      `earliest_safe_harvest_date`.
   - If a product's `phi_days` is missing, do **not** assume it is safe: say the
     PHI for that product is not available and that the label must be checked
     before harvesting.
   - If there is no spray on record, treat the PHI as satisfied and say that no
     spray is on record.

3. **Check the days-before-harvest rule in `config/crop-water.json`
   (optional, secondary).**
   - Find the crop (including Hindi/Marathi aliases) and its days-before-harvest
     field (for example `pre_harvest.stop_irrigation_days_before_harvest`).
   - If that value and `last_irrigated` both exist: `days_since_irrigation =
     today − last_irrigated`. If it is less than the days-before-harvest value,
     add one short line saying when the field was last irrigated and that this
     crop usually needs that many days without irrigation before harvest.
   - This line is advisory only: it never blocks harvest and never overrides
     the PHI. If the value or the date is missing, skip it silently.

4. **Check the mandi price (second most important factor).**
   - Call `get_nearest_district` with the farmer's `location` (as in the selling
     skill: prefer the city when unsure, using `get_coordinates`), then call
     `get_mandi_prices` with `commodity` = `crop`, `district` = the returned
     district, and `limit: 8`.
   - **Target date** = today if the PHI is satisfied, otherwise
     `earliest_safe_harvest_date`. Use the record whose `arrival_date` equals the
     target date; if none, use the most recent record **before** the target date.
     Always state its `arrival_date`, `age_days`, and `market`/`district`, and say
     it is previous data when it is not from the target date.
   - If `status` is `no_records`, retry with the same `commodity` and the farmer's
     `state` (no `district`), then with `commodity` alone. Say clearly that the
     price is from another mandi or older data.
   - If `status` is `error` or every attempt returns `no_records`, say that
     official mandi prices are currently unavailable. Never invent a price.
   - Compare the chosen record's `price_modal` with the other returned records
     and report only what happened (higher, lower, or similar to the recent
     records). Never predict a future price and never rely on forwarded messages
     or rumours.

5. **Decide — harvest only.**
   - **PHI not satisfied:** advise **not to harvest today** and give the
     `earliest_safe_harvest_date`. The price never changes this advice. Say that
     this is the pesticide label rule.
   - **PHI satisfied:** advise that harvesting today is allowed. Use the price
     as the second factor: if the latest price is similar to or higher than the
     recent records, it supports harvesting now; if it is clearly lower, say so,
     and say that harvesting is still label-safe and the decision is the
     farmer's. Do not advise waiting only for a price rise, and never advise
     waiting if the farmer says the crop is over-ripening or spoiling.
   - **PHI unknown for a sprayed product:** do not say harvesting is safe;
     tell the farmer to check the label's pre-harvest days first.
   - Never advise anything that conflicts with the PHI, even if the farmer asks
     to harvest anyway. Explain the date and leave the final decision to him.

6. **Reply format.** 2-4 short plain lines, no headings, no questions. Decision
   first ("आज कटाई न करें" / "आज कटाई कर सकते हैं"), then the PHI reason
   (last spray date, PHI days, and the earliest safe date), then the price with its
   date and market, then the optional irrigation line from step 3 if it applies.

7. **Never state numbers or dates the database, config, or tools did not
   return.** Do not invent spray dates, PHI days, prices, or dates. Say
   "जानकारी नहीं है" when a value is missing.