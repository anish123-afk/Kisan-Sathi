import { defineTool } from "eve/tools";
import { z } from "zod";

import { resolveLocation, type LocationCandidate } from "../lib/geocode";

/**
 * Open-Meteo precipitation probability.
 *
 * Primary model: ecmwf_ifs025 (ECMWF IFS 0.25°, global, covers India, provides
 * precipitation_probability). Fallback: gfs_global (NOAA GFS 0.25°) when the
 * primary returns null probabilities for the location. See README.md.
 */
const PRIMARY_MODEL = "ecmwf_ifs025";
const FALLBACK_MODELS = ["gfs_global"] as const;
const MODEL_METADATA_ID: Record<string, string> = {
  ecmwf_ifs025: "ecmwf_ifs025",
  gfs_global: "ncep_gfs025",
};

const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const METADATA_URL = (metadataId: string) =>
  `https://api.open-meteo.com/data/${metadataId}/static/meta.json`;
const TIMEZONE = "Asia/Kolkata";
const KOLKATA_OFFSET = "+05:30";
const FORECAST_DAYS = 3;

export interface ForecastStep {
  time: string;
  rain_probability_pct: number | null;
  rain_mm: number | null;
}

export interface ResolvedPrecipitationLocation {
  name: string;
  district: string | null;
  state: string | null;
  lat: number;
  lon: number;
}

type PrecipitationResponse =
  | { status: "ambiguous"; candidates: LocationCandidate[] }
  | { status: "not_found"; candidates: [] }
  | {
      status: "ok" | "no_probability_data";
      location: ResolvedPrecipitationLocation;
      model: string | null;
      forecast_issued_at: string | null;
      forecast_initialised_at: string | null;
      fetched_at: string;
      steps: ForecastStep[];
      rain_next_6h_max_pct: number | null;
      rain_next_24h_max_pct: number | null;
      notes: string[];
    };

interface OpenMeteoForecast {
  error?: boolean;
  reason?: string;
  hourly?: {
    time?: string[];
    precipitation_probability?: (number | null)[];
    precipitation?: (number | null)[];
  };
}

interface ModelMetadata {
  issuedAt: string | null;
  initialisedAt: string | null;
  note?: string;
}

/** Format a Unix-seconds timestamp as an ISO string with the +05:30 offset. */
export function toKolkataIso(epochSeconds: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochSeconds * 1000));

  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "00";

  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}${KOLKATA_OFFSET}`;
}

/** Parse an Open-Meteo local (Asia/Kolkata) hourly timestamp to epoch millis. */
function stepTimeMs(time: string): number {
  return Date.parse(`${time}:00${KOLKATA_OFFSET}`);
}

function maxProbabilityInWindow(
  steps: ForecastStep[],
  nowMs: number,
  hours: number,
): number | null {
  const endMs = nowMs + hours * 60 * 60 * 1000;
  let max: number | null = null;
  for (const step of steps) {
    const ms = stepTimeMs(step.time);
    if (!Number.isFinite(ms) || ms < nowMs || ms >= endMs) continue;
    if (typeof step.rain_probability_pct !== "number") continue;
    max = max === null ? step.rain_probability_pct : Math.max(max, step.rain_probability_pct);
  }
  return max;
}

async function fetchForecast(
  lat: number,
  lon: number,
  model: string,
): Promise<{ steps: ForecastStep[]; hasProbability: boolean }> {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    hourly: "precipitation_probability,precipitation",
    timezone: TIMEZONE,
    forecast_days: String(FORECAST_DAYS),
    models: model,
  });

  const response = await fetch(`${FORECAST_URL}?${params.toString()}`);
  if (!response.ok) {
    throw new Error(`Open-Meteo forecast failed with HTTP ${response.status}.`);
  }

  const data = (await response.json()) as OpenMeteoForecast;
  if (data.error) {
    throw new Error(`Open-Meteo forecast failed: ${data.reason ?? "unknown error"}.`);
  }

  const times = data.hourly?.time ?? [];
  const probabilities = data.hourly?.precipitation_probability ?? [];
  const precipitation = data.hourly?.precipitation ?? [];

  const steps: ForecastStep[] = times.map((time, index) => ({
    time,
    rain_probability_pct:
      typeof probabilities[index] === "number" ? probabilities[index]! : null,
    rain_mm: typeof precipitation[index] === "number" ? precipitation[index]! : null,
  }));

  return {
    steps,
    hasProbability: probabilities.some((value) => typeof value === "number"),
  };
}

async function fetchModelMetadata(model: string): Promise<ModelMetadata> {
  const metadataId = MODEL_METADATA_ID[model] ?? model;
  try {
    const response = await fetch(METADATA_URL(metadataId));
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const data = (await response.json()) as {
      last_run_availability_time?: number | string;
      last_run_initialisation_time?: number | string;
    };

    const availability = Number(data.last_run_availability_time);
    const initialisation = Number(data.last_run_initialisation_time);
    const issuedAt = Number.isFinite(availability) ? toKolkataIso(availability) : null;
    const initialisedAt = Number.isFinite(initialisation)
      ? toKolkataIso(initialisation)
      : null;

    if (issuedAt === null || initialisedAt === null) {
      return {
        issuedAt,
        initialisedAt,
        note: "Open-Meteo metadata did not include valid model run timestamps.",
      };
    }
    return { issuedAt, initialisedAt };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      issuedAt: null,
      initialisedAt: null,
      note: `Could not read Open-Meteo model metadata (${message}); forecast age is unknown.`,
    };
  }
}

export default defineTool({
  description:
    "Get the hourly rain probability and rain amount for an Indian village over the next 3 days, plus the age of the forecast. Resolves the village first with OpenStreetMap and returns status ambiguous/not_found with candidates when it cannot identify one place, so you can ask the farmer one short question. Never guess a location and never invent rainfall numbers.",
  inputSchema: z.object({
    village: z.string().min(1).describe("Village, town, or city name as the farmer said it"),
    taluka: z.string().min(1).optional().describe("Taluka or tehsil, if known"),
    district: z.string().min(1).optional().describe("District, if known"),
    state: z.string().min(1).optional().describe("State, if known"),
  }),
  async execute({ village, taluka, district, state }): Promise<PrecipitationResponse> {
    const resolved = await resolveLocation(village, { taluka, district, state });

    if (resolved.status === "ambiguous") {
      return { status: "ambiguous", candidates: resolved.candidates };
    }
    if (resolved.status === "not_found") {
      return { status: "not_found", candidates: [] };
    }

    const place = resolved.location;
    const nowMs = Date.now();
    const notes: string[] = [];
    let model: string | null = null;
    let steps: ForecastStep[] = [];
    let lastSteps: ForecastStep[] = [];

    for (const candidateModel of [PRIMARY_MODEL, ...FALLBACK_MODELS]) {
      try {
        const forecast = await fetchForecast(place.lat, place.lon, candidateModel);
        lastSteps = forecast.steps;
        if (!forecast.hasProbability) {
          notes.push(
            `No precipitation_probability values were available from ${candidateModel} for this location.`,
          );
          continue;
        }
        model = candidateModel;
        steps = forecast.steps;
        if (candidateModel !== PRIMARY_MODEL) {
          notes.push(`Used fallback model ${candidateModel} because the primary model had no probability data.`);
        }
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notes.push(`${candidateModel} forecast failed: ${message}`);
      }
    }

    const location: ResolvedPrecipitationLocation = {
      name: place.name,
      district: place.district,
      state: place.state,
      lat: place.lat,
      lon: place.lon,
    };

    if (model === null) {
      return {
        status: "no_probability_data",
        location,
        model: null,
        forecast_issued_at: null,
        forecast_initialised_at: null,
        fetched_at: toKolkataIso(Math.floor(nowMs / 1000)),
        steps: lastSteps,
        rain_next_6h_max_pct: null,
        rain_next_24h_max_pct: null,
        notes,
      };
    }

    const metadata = await fetchModelMetadata(model);
    if (metadata.note) notes.push(metadata.note);

    return {
      status: "ok",
      location,
      model,
      forecast_issued_at: metadata.issuedAt,
      forecast_initialised_at: metadata.initialisedAt,
      fetched_at: toKolkataIso(Math.floor(nowMs / 1000)),
      steps,
      rain_next_6h_max_pct: maxProbabilityInWindow(steps, nowMs, 6),
      rain_next_24h_max_pct: maxProbabilityInWindow(steps, nowMs, 24),
      notes,
    };
  },
});
