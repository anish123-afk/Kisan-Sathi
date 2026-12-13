import { defineTool } from "eve/tools";
import { z } from "zod";
import districtCoordinatesJson from "../../config/district_coordinates.json";
import { resolveLocation } from "../lib/geocode";

type DistrictCoord = { latitude: number; longitude: number };
const DISTRICT_COORDS = districtCoordinatesJson as Record<string, DistrictCoord>;

const OSRM_BASE_URL = "https://router.project-osrm.org/route/v1/driving";
const DEFAULT_OSRM_MIN_INTERVAL_MS = 1100;
const MAX_ROAD_DISTANCE_CANDIDATES = 3;

// Module-wide so the 1 request/second limit holds across calls in one process.
let lastOsrmRequestAt = Number.NEGATIVE_INFINITY;

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function osrmDistanceKm(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): Promise<number | null> {
  try {
    const url = `${OSRM_BASE_URL}/${fromLon},${fromLat};${toLon},${toLat}?overview=false`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const data = (await res.json()) as { routes?: Array<{ distance?: number }> };
    const meters = data.routes?.[0]?.distance;
    return typeof meters === "number" && Number.isFinite(meters) ? meters / 1000 : null;
  } catch {
    return null;
  }
}

function osrmMinIntervalMs(): number {
  const raw = process.env.OSRM_MIN_INTERVAL_MS?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_OSRM_MIN_INTERVAL_MS;
}

function osrmUserAgent(): string | undefined {
  return (
    process.env.OSRM_USER_AGENT?.trim() ||
    process.env.NOMINATIM_USER_AGENT?.trim() ||
    undefined
  );
}

async function throttleOsrm(): Promise<void> {
  const interval = osrmMinIntervalMs();
  if (interval > 0) {
    const wait = lastOsrmRequestAt + interval - Date.now();
    if (wait > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
    }
  }
  lastOsrmRequestAt = Date.now();
}

async function osrmRoadDistanceKm(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): Promise<number | null> {
  await throttleOsrm();
  const userAgent = osrmUserAgent();
  try {
    const url = `${OSRM_BASE_URL}/${fromLon},${fromLat};${toLon},${toLat}?overview=false`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(5000),
      ...(userAgent ? { headers: { "User-Agent": userAgent } } : {}),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { routes?: Array<{ distance?: number }> };
    const meters = data.routes?.[0]?.distance;
    return typeof meters === "number" && Number.isFinite(meters) ? meters / 1000 : null;
  } catch {
    return null;
  }
}

function normalizeDistrictName(name: string): string {
  return name.trim().toLowerCase();
}

interface CandidateDistrictMatch {
  district: string;
  coord: DistrictCoord;
}

export type CandidateDistrictResult =
  | {
      status: "ok";
      district: string;
      distance_km: number;
      distance_method: "osrm" | "straight_line";
      skipped_candidates: string[];
    }
  | {
      status: "no_candidate_in_config" | "not_found";
      district: null;
      distance_km: null;
      distance_method: null;
      skipped_candidates: string[];
    };

function matchConfigDistricts(candidateDistricts: string[]): {
  matched: CandidateDistrictMatch[];
  skipped: string[];
} {
  const configByName = new Map<string, string>();
  for (const configName of Object.keys(DISTRICT_COORDS)) {
    configByName.set(normalizeDistrictName(configName), configName);
  }

  const matched: CandidateDistrictMatch[] = [];
  const skipped: string[] = [];
  const seenMatched = new Set<string>();
  const seenSkipped = new Set<string>();

  for (const raw of candidateDistricts) {
    const name = raw.trim();
    if (!name) continue;
    const key = normalizeDistrictName(name);
    const configName = configByName.get(key);

    if (configName === undefined) {
      if (!seenSkipped.has(key)) {
        seenSkipped.add(key);
        skipped.push(name);
      }
      continue;
    }

    if (seenMatched.has(configName)) continue;
    seenMatched.add(configName);
    matched.push({ district: configName, coord: DISTRICT_COORDS[configName]! });
  }

  return { matched, skipped };
}

async function findNearestDistrictFromCandidates(
  location: string,
  candidateDistricts: string[],
): Promise<CandidateDistrictResult> {
  const { matched, skipped } = matchConfigDistricts(candidateDistricts);

  if (matched.length === 0) {
    return {
      status: "no_candidate_in_config",
      district: null,
      distance_km: null,
      distance_method: null,
      skipped_candidates: skipped,
    };
  }

  const geo = await resolveLocation(location);
  if (geo.status === "not_found" || geo.candidates.length === 0) {
    return {
      status: "not_found",
      district: null,
      distance_km: null,
      distance_method: null,
      skipped_candidates: skipped,
    };
  }

  const origin = geo.location ?? geo.candidates[0]!;
  const closest = matched
    .map((item) => ({
      ...item,
      straightKm: haversineKm(origin.lat, origin.lon, item.coord.latitude, item.coord.longitude),
    }))
    .sort((a, b) => a.straightKm - b.straightKm)
    .slice(0, MAX_ROAD_DISTANCE_CANDIDATES);

  const withRoadDistance: Array<CandidateDistrictMatch & { straightKm: number; roadKm: number | null }> = [];
  for (const item of closest) {
    const roadKm = await osrmRoadDistanceKm(
      origin.lat,
      origin.lon,
      item.coord.latitude,
      item.coord.longitude,
    );
    withRoadDistance.push({ ...item, roadKm });
  }

  const osrmFailed = withRoadDistance.some((item) => item.roadKm === null);
  const best = withRoadDistance
    .map((item) => ({
      district: item.district,
      distanceKm: osrmFailed ? item.straightKm : item.roadKm!,
    }))
    .sort((a, b) => a.distanceKm - b.distanceKm)[0]!;

  return {
    status: "ok",
    district: best.district,
    distance_km: Number(best.distanceKm.toFixed(2)),
    distance_method: osrmFailed ? "straight_line" : "osrm",
    skipped_candidates: skipped,
  };
}

export default defineTool({
  description:
    "Find the nearest mandi district from config/district_coordinates.json for a farmer's location. " +
    "Returns the exact district name if it matches, or uses geocoding + OSRM public route API to find the nearest district and driving distance in km. " +
    "When candidate_districts is provided, only those districts are considered; names missing from the config are returned in skipped_candidates.",
  inputSchema: z.object({
    location: z.string().min(1).describe("Farmer's village, town, city, or district name"),
    candidate_districts: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "Optional district names to consider exclusively. Matched case-insensitively after trimming; unmatched names are returned in skipped_candidates.",
      ),
  }),
  async execute({ location, candidate_districts }) {
    if (candidate_districts !== undefined) {
      return findNearestDistrictFromCandidates(location, candidate_districts);
    }

    const query = location.trim().toLowerCase();
    for (const districtName of Object.keys(DISTRICT_COORDS)) {
      if (districtName.toLowerCase() === query) {
        return {
          status: "ok" as const,
          district: districtName,
          distance_km: 0,
          matched_exact: true,
          source: "exact_match",
        };
      }
    }

    const geo = await resolveLocation(location);
    if (geo.status === "not_found" || geo.candidates.length === 0) {
      return {
        status: "not_found" as const,
        district: null,
        distance_km: null,
        matched_exact: false,
        source: "none",
      };
    }

    const origin = geo.location ?? geo.candidates[0]!;
    const ranked = Object.entries(DISTRICT_COORDS)
      .map(([name, coord]) => ({
        name,
        coord,
        approxKm: haversineKm(origin.lat, origin.lon, coord.latitude, coord.longitude),
      }))
      .sort((a, b) => a.approxKm - b.approxKm)
      .slice(0, 5);

    const osrmResults = await Promise.all(
      ranked.map(async (item) => {
        const roadKm = await osrmDistanceKm(
          origin.lat,
          origin.lon,
          item.coord.latitude,
          item.coord.longitude,
        );
        return {
          name: item.name,
          distanceKm: roadKm ?? item.approxKm,
          usedOsrm: roadKm !== null,
        };
      }),
    );

    osrmResults.sort((a, b) => a.distanceKm - b.distanceKm);
    const best = osrmResults[0]!;

    return {
      status: "ok" as const,
      district: best.name,
      distance_km: Number(best.distanceKm.toFixed(2)),
      matched_exact: false,
      source: best.usedOsrm ? "osrm" : "haversine_fallback",
    };
  },
});
