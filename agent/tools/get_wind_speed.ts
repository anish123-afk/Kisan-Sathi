import { defineTool } from "eve/tools";
import { z } from "zod";

const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const TIMEZONE = "Asia/Kolkata";
const KOLKATA_OFFSET = "+05:30";
const HIGH_WIND_KMH = 15;

export interface WindStep {
  time: string;
  wind_speed_kmh: number | null;
}

export interface WindSpeedResult {
  status: "ok";
  lat: number;
  lon: number;
  fetched_at: string;
  wind_next_6h_max_kmh: number | null;
  wind_next_24h_max_kmh: number | null;
  high_wind_warning: boolean;
  steps: WindStep[];
}

function toKolkataNowIso(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);

  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "00";

  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}${KOLKATA_OFFSET}`;
}

function maxWindInWindow(steps: WindStep[], nowMs: number, hours: number): number | null {
  const endMs = nowMs + hours * 60 * 60 * 1000;
  let max: number | null = null;
  for (const step of steps) {
    const ms = Date.parse(`${step.time}:00${KOLKATA_OFFSET}`);
    if (!Number.isFinite(ms) || ms < nowMs || ms >= endMs) continue;
    if (typeof step.wind_speed_kmh !== "number") continue;
    max = max === null ? step.wind_speed_kmh : Math.max(max, step.wind_speed_kmh);
  }
  return max;
}

export default defineTool({
  description:
    "Get the hourly wind speed forecast (km/h) for a latitude and longitude using Open-Meteo. Call this with coordinates from get_coordinates before advising on spraying.",
  inputSchema: z.object({
    lat: z.number().min(-90).max(90).describe("Latitude from get_coordinates"),
    lon: z.number().min(-180).max(180).describe("Longitude from get_coordinates"),
  }),
  async execute({ lat, lon }): Promise<WindSpeedResult> {
    const params = new URLSearchParams({
      latitude: String(lat),
      longitude: String(lon),
      hourly: "wind_speed_10m",
      wind_speed_unit: "kmh",
      forecast_days: "3",
      timezone: TIMEZONE,
    });

    const response = await fetch(`${FORECAST_URL}?${params.toString()}`);
    if (!response.ok) {
      throw new Error(`Open-Meteo wind forecast failed with HTTP ${response.status}`);
    }

    const data = (await response.json()) as {
      hourly?: { time?: string[]; wind_speed_10m?: (number | null)[] };
    };

    const times = data.hourly?.time ?? [];
    const speeds = data.hourly?.wind_speed_10m ?? [];
    const steps: WindStep[] = times.map((time, idx) => ({
      time,
      wind_speed_kmh: typeof speeds[idx] === "number" ? speeds[idx] : null,
    }));

    const nowMs = Date.now();
    const wind6 = maxWindInWindow(steps, nowMs, 6);
    const wind24 = maxWindInWindow(steps, nowMs, 24);

    return {
      status: "ok",
      lat,
      lon,
      fetched_at: toKolkataNowIso(),
      wind_next_6h_max_kmh: wind6,
      wind_next_24h_max_kmh: wind24,
      high_wind_warning: wind6 !== null && wind6 >= HIGH_WIND_KMH,
      steps: steps.slice(0, 24),
    };
  },
});
