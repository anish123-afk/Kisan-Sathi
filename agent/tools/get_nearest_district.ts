import { defineTool } from "eve/tools";
import { z } from "zod";
import districtCoordinatesJson from "../../config/district_coordinates.json";
import { resolveLocation } from "../lib/geocode";

type Coord = { latitude: number; longitude: number };
const DISTRICT_COORDS = districtCoordinatesJson as Record<string, Coord>;
// district -> market -> coordinates (optional market-level overrides)
const MANDI_COORDS: Record<string, Record<string, Coord>> = {};

const OSRM_BASE_URL = "https://router.project-osrm.org/route/v1/driving";
const DEFAULT_OSRM_MIN_INTERVAL_MS = 1100;
const MAX_ROAD_DISTANCE_CANDIDATES = 3;
const ROAD_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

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

// ---------- OSRM: one request at a time, spaced out, cached ----------
let lastOsrmRequestAt = Number.NEGATIVE_INFINITY;
let osrmQueue: Promise<unknown> = Promise.resolve();
const roadCache = new Map<string, { km: number; at: number }>();

function osrmMinIntervalMs(): number {
  const raw = process.env.OSRM_MIN_INTERVAL_MS?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_OSRM_MIN_INTERVAL_MS;
}

function osrmUserAgent(): string | undefined {
  return process.env.OSRM_USER_AGENT?.trim() || process.env.NOMINATIM_USER_AGENT?.trim() || undefined;
}

function osrmRoadDistanceKm(
  fromLat: number, fromLon: number, toLat: number, toLon: number,
): Promise<number | null> {
  const key = [fromLat, fromLon, toLat, toLon].map((n) => n.toFixed(3)).join(",");
  const hit = roadCache.get(key);
  if (hit && Date.now() - hit.at < ROAD_CACHE_TTL_MS) return Promise.resolve(hit.km);

  // Chain onto the queue so concurrent calls can never fire together.
  const run = osrmQueue.then(async (): Promise<number | null> => {
    const wait = lastOsrmRequestAt + osrmMinIntervalMs() - Date.now();
    if (wait > 0) await new Promise<void>((r) => setTimeout(r, wait));
    lastOsrmRequestAt = Date.now();
    const userAgent = osrmUserAgent();
    try {
      const res = await fetch(
        `${OSRM_BASE_URL}/${fromLon},${fromLat};${toLon},${toLat}?overview=false`,
        {
          signal: AbortSignal.timeout(5000),
          ...(userAgent ? { headers: { "User-Agent": userAgent } } : {}),
        },
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { routes?: Array<{ distance?: number }> };
      const meters = data.routes?.[0]?.distance;
      if (typeof meters !== "number" || !Number.isFinite(meters)) return null;
      roadCache.set(key, { km: meters / 1000, at: Date.now() });
      return meters / 1000;
    } catch {
      return null;
    }
  });
  osrmQueue = run; // run never rejects
  return run;
}

// ---------- Name matching ----------
// Extend with the spellings you see in Agmarknet vs your config.
const ALIASES: Record<string, string> = { nasik: "nashik" };

function norm(name: string): string {
  const n = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return ALIASES[n] ?? n;
}

function findKey<T>(obj: Record<string, T>, name: string): string | undefined {
  const n = norm(name);
  return Object.keys(obj).find((k) => norm(k) === n);
}

// ---------- Destinations ----------
type Dest = {
  district: string;
  market: string | null;
  coord: Coord;
  level: "market" | "district_centre";
};

function destFor(district: string, market?: string): Dest | null {
  const mDistrict = findKey(MANDI_COORDS, district);
  if (market && mDistrict) {
    const markets = MANDI_COORDS[mDistrict]!;
    const mMarket = findKey(markets, market);
    if (mMarket) {
      return { district: mDistrict, market: mMarket, coord: markets[mMarket]!, level: "market" };
    }
  }
  const dName = findKey(DISTRICT_COORDS, district);
  return dName
    ? { district: dName, market: null, coord: DISTRICT_COORDS[dName]!, level: "district_centre" }
    : null;
}

function allDests(): Dest[] {
  const out: Dest[] = [];
  for (const [district, markets] of Object.entries(MANDI_COORDS)) {
    for (const [market, coord] of Object.entries(markets)) {
      out.push({ district, market, coord, level: "market" });
    }
  }
  for (const [district, coord] of Object.entries(DISTRICT_COORDS)) {
    if (!findKey(MANDI_COORDS, district)) {
      out.push({ district, market: null, coord, level: "district_centre" });
    }
  }
  return out;
}

// ---------- Result ----------
type NearestResult = {
  status: "ok" | "no_candidate_in_config" | "not_found";
  district: string | null;
  market: string | null;
  location_level: "market" | "district_centre" | null;
  distance_km: number | null;
  distance_method: "osrm" | "straight_line" | "assumed" | null;
  distance_assumed: boolean;
  skipped_candidates: string[];
};

const fail = (
  status: "no_candidate_in_config" | "not_found",
  skipped: string[],
): NearestResult => ({
  status, district: null, market: null, location_level: null,
  distance_km: null, distance_method: null, distance_assumed: false,
  skipped_candidates: skipped,
});

export default defineTool({
  description:
    "Find the nearest mandi for a farmer's location. Works at market level when the market is in " +
    "config/mandi_coordinates.json, otherwise at district-centre level (location_level says which). " +
    "Uses geocoding plus the OSRM public route API for road distance in km. When candidates is provided " +
    "(for example the district and market pairs that have data for the crop), only those are considered; " +
    "names missing from the config come back in skipped_candidates. If distance_assumed is true the " +
    "distance is an assumption, not a measurement.",
  inputSchema: z.object({
    location: z.string().min(1).describe("Farmer's village, town, city, or district name"),
    state: z.string().optional().describe("Farmer's state, to pick the right place when names repeat"),
    candidates: z
      .array(z.object({ district: z.string().min(1), market: z.string().min(1).optional() }))
      .optional()
      .describe("Optional district/market pairs to consider exclusively"),
    candidate_districts: z
      .array(z.string().min(1))
      .optional()
      .describe("Legacy: district names only. Prefer candidates."),
  }),
  async execute({ location, state, candidates, candidate_districts }): Promise<NearestResult> {
    const requested: Array<{ district: string; market?: string }> | undefined =
      candidates ?? candidate_districts?.map((district) => ({ district }));

    let dests: Dest[];
    const skipped: string[] = [];

    if (requested) {
      const seen = new Set<string>();
      dests = [];
      for (const c of requested) {
        const d = destFor(c.district, c.market);
        if (!d) {
          skipped.push(c.market ? `${c.market}, ${c.district}` : c.district);
          continue;
        }
        const key = `${d.district}|${d.market ?? ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          dests.push(d);
        }
      }
      if (dests.length === 0) return fail("no_candidate_in_config", skipped);
    } else {
      const exact = findKey(DISTRICT_COORDS, location);
      if (exact) {
        // The farmer only gave a district name, so the real distance is unknown.
        return {
          status: "ok", district: exact, market: null, location_level: "district_centre",
          distance_km: 0, distance_method: "assumed", distance_assumed: true,
          skipped_candidates: [],
        };
      }
      dests = allDests();
    }

    const geo = await resolveLocation(location, state ? { state } : undefined);
    if (geo.status === "not_found" || geo.candidates.length === 0) {
      return fail("not_found", skipped);
    }
    const origin = geo.location ?? geo.candidates[0]!;

    const closest = dests
      .map((d) => ({
        ...d,
        straightKm: haversineKm(origin.lat, origin.lon, d.coord.latitude, d.coord.longitude),
      }))
      .sort((a, b) => a.straightKm - b.straightKm)
      .slice(0, MAX_ROAD_DISTANCE_CANDIDATES);

    const withRoad: Array<(typeof closest)[number] & { roadKm: number | null }> = [];
    for (const d of closest) {
      const roadKm = await osrmRoadDistanceKm(
        origin.lat, origin.lon, d.coord.latitude, d.coord.longitude,
      );
      withRoad.push({ ...d, roadKm });
    }

    // Compare like with like: if any road lookup failed, use straight-line for all.
    const osrmFailed = withRoad.some((d) => d.roadKm === null);
    const best = withRoad
      .map((d) => ({ ...d, distanceKm: osrmFailed ? d.straightKm : d.roadKm! }))
      .sort((a, b) => a.distanceKm - b.distanceKm)[0]!;

    return {
      status: "ok",
      district: best.district,
      market: best.market,
      location_level: best.level,
      distance_km: Number(best.distanceKm.toFixed(2)),
      distance_method: osrmFailed ? "straight_line" : "osrm",
      distance_assumed: false,
      skipped_candidates: skipped,
    };
  },
});