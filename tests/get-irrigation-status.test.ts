import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import getIrrigationStatus, {
  type IrrigationStatusResult,
} from "../agent/tools/get_irrigation_status";

const DEC_12 = new Date("2026-12-12T10:00:00+05:30");
const JUL_15 = new Date("2026-07-15T10:00:00+05:30");

function run(input: Record<string, unknown>): Promise<IrrigationStatusResult> {
  return (
    getIrrigationStatus.execute as unknown as (
      input: Record<string, unknown>,
      ctx: unknown,
    ) => Promise<IrrigationStatusResult>
  )(input, {});
}

describe("get_irrigation_status tool", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: DEC_12 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns ask_more_info when the crop has no config data", async () => {
    const result = await run({
      crop: "dragonfruit",
      days_since_last: 5,
      soil_observation: "moist",
      rain_next_6h_max_pct: 10,
      rain_next_24h_max_pct: 10,
    });

    expect(result.today).toBe("2026-12-12");
    expect(result.season).toBe("rabi");
    expect(result.days_since_last_irrigation).toBe(5);
    expect(result.interval_days).toBeNull();
    expect(result.status).toBeNull();
    expect(result.depth_mm).toBeNull();
    expect(result.config_source).toBeNull();
    expect(result.suggestion).toBe("ask_more_info");
    expect(result.reasons.join(" ")).toMatch(/No irrigation data/i);
  });

  it("rejects a future last-irrigation date", async () => {
    const result = await run({
      crop: "tomato",
      last_irrigated_date: "2026-12-15",
      soil_observation: "moist",
      rain_next_6h_max_pct: 10,
      rain_next_24h_max_pct: 10,
    });

    expect(result.today).toBe("2026-12-12");
    expect(result.days_since_last_irrigation).toBeNull();
    expect(result.suggestion).toBe("ask_more_info");
    expect(result.reasons.join(" ")).toMatch(/future/i);
    expect(result.missing_inputs).toContain("last_irrigated_date not in the future");
  });

  it("rejects a date older than 60 days", async () => {
    const result = await run({
      crop: "tomato",
      last_irrigated_date: "2026-10-01",
      soil_observation: "moist",
    });

    expect(result.days_since_last_irrigation).toBeNull();
    expect(result.suggestion).toBe("ask_more_info");
    expect(result.reasons.join(" ")).toMatch(/60-day limit/i);
  });

  it("asks for the last-irrigation time when neither date nor days is given", async () => {
    const result = await run({
      crop: "tomato",
      soil_observation: "moist",
      rain_next_6h_max_pct: 10,
      rain_next_24h_max_pct: 10,
    });

    expect(result.days_since_last_irrigation).toBeNull();
    expect(result.suggestion).toBe("ask_more_info");
    expect(result.missing_inputs).toContain(
      "last_irrigated_date or days_since_last",
    );
  });

  it("rechecks in the evening when the soil is dry but very high rain is likely", async () => {
    const result = await run({
      crop: "tomato",
      days_since_last: 7,
      soil_observation: "dry",
      rain_next_6h_max_pct: 75,
      rain_next_24h_max_pct: 80,
    });

    expect(result.season).toBe("rabi");
    expect(result.interval_days).toEqual({ min: 6, max: 8 });
    expect(result.status).toBe("due");
    expect(result.suggestion).toBe("recheck_evening");
    expect(result.reasons.join(" ")).toMatch(/6-hour rain chance/i);
  });

  it("irrigates today when the soil is dry and rain is unlikely", async () => {
    const result = await run({
      crop: "tomato",
      days_since_last: 7,
      soil_observation: "dry",
      rain_next_6h_max_pct: 10,
      rain_next_24h_max_pct: 15,
    });

    expect(result.suggestion).toBe("irrigate_today");
    expect(result.reasons.join(" ")).toMatch(/soil is dry/i);
  });

  it("applies the pre-harvest wait rule from config, including Marathi crop names", async () => {
    const result = await run({
      crop: "कांदा",
      growth_stage: "pre_harvest",
      days_since_last: 12,
      soil_observation: "moist",
      rain_next_6h_max_pct: 10,
      rain_next_24h_max_pct: 10,
    });

    expect(result.season).toBe("rabi");
    expect(result.interval_days).toEqual({ min: 10, max: 15 });
    expect(result.depth_mm).toBe(45);
    expect(result.config_source).toMatch(/onion/i);
    expect(result.suggestion).toBe("wait");
    expect(result.reasons.join(" ")).toMatch(/pre-harvest/i);
    expect(result.reasons.join(" ")).toMatch(/Stop irrigation/i);
  });

  it("accepts a farmer-reported 'N days ago' number", async () => {
    const result = await run({
      crop: "tomato",
      days_since_last: 8,
      soil_observation: "moist",
      rain_next_6h_max_pct: 5,
      rain_next_24h_max_pct: 5,
    });

    expect(result.days_since_last_irrigation).toBe(8);
    expect(result.interval_days).toEqual({ min: 6, max: 8 });
    expect(result.status).toBe("due");
    expect(result.suggestion).toBe("light_irrigation");
    expect(result.reasons.join(" ")).toMatch(/reported the last irrigation as 8 days ago/i);
  });

  it("changes the interval and decision with the season", async () => {
    const rabi = await run({
      crop: "tomato",
      days_since_last: 7,
      soil_observation: "moist",
      rain_next_6h_max_pct: 5,
      rain_next_24h_max_pct: 5,
    });

    expect(rabi.today).toBe("2026-12-12");
    expect(rabi.season).toBe("rabi");
    expect(rabi.interval_days).toEqual({ min: 6, max: 8 });
    expect(rabi.status).toBe("due");
    expect(rabi.suggestion).toBe("light_irrigation");

    vi.setSystemTime(JUL_15);

    const kharif = await run({
      crop: "tomato",
      days_since_last: 7,
      soil_observation: "moist",
      rain_next_6h_max_pct: 5,
      rain_next_24h_max_pct: 5,
    });

    expect(kharif.today).toBe("2026-07-15");
    expect(kharif.season).toBe("kharif");
    expect(kharif.interval_days).toEqual({ min: 4, max: 6 });
    expect(kharif.status).toBe("overdue");
    expect(kharif.suggestion).toBe("irrigate_today");
  });

  it("recognizes a Hindi tomato alias", async () => {
    const result = await run({
      crop: "टमाटर",
      days_since_last: 7,
      soil_observation: "moist",
      rain_next_6h_max_pct: 5,
      rain_next_24h_max_pct: 5,
    });

    expect(result.suggestion).not.toBe("ask_more_info");
    expect(result.config_source).toMatch(/tomato/i);
    expect(result.interval_days).not.toBeNull();
  });
});
