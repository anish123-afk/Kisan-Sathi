import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Shared village -> coordinate resolution used by the weather tools.
 *
 * Both tools call this helper directly (never through the model). Results come
 * from the public OpenStreetMap Nominatim search API, are limited to India, and
 * are cached on disk by query. Requests are throttled to at most one per second
 * as the Nominatim usage policy requires.
 */

const NOMINATIM_SEARCH_URL = "https://nominatim.openstreetmap.org/search";
const DEFAULT_CACHE_DIR = path.join(process.cwd(), ".eve", "cache", "geocode");
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MIN_INTERVAL_MS = 1100;
const NOMINATIM_LIMIT = 5;

// India bounding box. Results outside it are rejected.
const INDIA_LAT_MIN = 6;
const INDIA_LAT_MAX = 37;
const INDIA_LON_MIN = 68;
const INDIA_LON_MAX = 98;

export interface LocationHints {
  taluka?: string;
  district?: string;
  state?: string;
}

export interface LocationCandidate {
  name: string;
  district: string | null;
  state: string | null;
  lat: number;
  lon: number;
  type: string;
}

export type ResolveLocationResult =
  | {
      status: "single_confident";
      candidates: LocationCandidate[];
      location: LocationCandidate;
    }
  | { status: "ambiguous"; candidates: LocationCandidate[]; location: null }
  | { status: "not_found"; candidates: []; location: null };

/** Test seams. Production callers pass only the first two arguments. */
export interface ResolveLocationDeps {
  fetch?: typeof fetch;
  cacheDir?: string;
  minIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface NominatimResult {
  display_name?: string;
  name?: string;
  lat?: string;
  lon?: string;
  type?: string;
  category?: string;
  class?: string;
  address?: Record<string, string | undefined>;
}

interface CacheEntry {
  savedAt: number;
  query: string;
  candidates: LocationCandidate[];
}

// Module-wide so throttling holds across calls and tools in one process.
let lastNominatimRequestAt = Number.NEGATIVE_INFINITY;

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Build the free-text Nominatim query from the village and optional hints. */
export function buildLocationQuery(village: string, hints: LocationHints = {}): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const raw of [village, hints.taluka, hints.district, hints.state]) {
    const value = raw?.trim();
    if (!value) continue;
    const key = normalize(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    parts.push(value);
  }
  return parts.join(", ");
}

function parseCandidate(result: NominatimResult): LocationCandidate | null {
  const lat = Number.parseFloat(result.lat ?? "");
  const lon = Number.parseFloat(result.lon ?? "");
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < INDIA_LAT_MIN || lat > INDIA_LAT_MAX) return null;
  if (lon < INDIA_LON_MIN || lon > INDIA_LON_MAX) return null;

  const address = result.address ?? {};
  const name =
    address.village ??
    address.town ??
    address.municipality ??
    address.hamlet ??
    address.suburb ??
    address.city ??
    result.name ??
    result.display_name;

  if (!name || !name.trim()) return null;

  const district =
    address.state_district ?? address.city_district ?? address.county ?? address.district ?? null;
  const state = address.state ?? null;
  const type = (result.type ?? result.class ?? "unknown").trim();

  return {
    name: name.trim(),
    district: district?.trim() || null,
    state: state?.trim() || null,
    lat,
    lon,
    type: type || "unknown",
  };
}

function dedupeCandidates(candidates: LocationCandidate[]): LocationCandidate[] {
  const seen = new Set<string>();
  const unique: LocationCandidate[] = [];
  for (const candidate of candidates) {
    const key = `${candidate.lat.toFixed(4)},${candidate.lon.toFixed(4)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

function matchesState(candidateState: string | null, hint: string): boolean {
  if (!candidateState) return true; // never reject a result that simply omits state
  const actual = normalize(candidateState);
  const expected = normalize(hint);
  if (!actual || !expected) return true;
  return actual === expected || actual.includes(expected) || expected.includes(actual);
}

function cacheFile(cacheDir: string, query: string): string {
  const hash = createHash("sha256").update(query).digest("hex");
  return path.join(cacheDir, `${hash}.json`);
}

function readCache(cacheDir: string, query: string, now: number): LocationCandidate[] | null {
  try {
    const entry = JSON.parse(readFileSync(cacheFile(cacheDir, query), "utf8")) as CacheEntry;
    if (!entry || entry.query !== query) return null;
    if (typeof entry.savedAt !== "number" || now - entry.savedAt > CACHE_TTL_MS) return null;
    if (!Array.isArray(entry.candidates)) return null;
    return entry.candidates;
  } catch {
    return null;
  }
}

function writeCache(
  cacheDir: string,
  query: string,
  candidates: LocationCandidate[],
  now: number,
): void {
  try {
    mkdirSync(cacheDir, { recursive: true });
    const entry: CacheEntry = { savedAt: now, query, candidates };
    writeFileSync(cacheFile(cacheDir, query), JSON.stringify(entry), "utf8");
  } catch {
    // A read-only cache directory must not fail a lookup.
  }
}

async function throttle(
  minIntervalMs: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (minIntervalMs > 0) {
    const wait = lastNominatimRequestAt + minIntervalMs - now();
    if (wait > 0) await sleep(wait);
  }
  lastNominatimRequestAt = now();
}

async function searchNominatim(
  query: string,
  fetchImpl: typeof fetch,
): Promise<LocationCandidate[]> {
  const userAgent = process.env.NOMINATIM_USER_AGENT?.trim();
  if (!userAgent) {
    throw new Error(
      "NOMINATIM_USER_AGENT is not set. Nominatim requires a descriptive User-Agent with a contact, e.g. \"KisanSaathi/1.0 (you@example.com)\".",
    );
  }

  const params = new URLSearchParams({
    q: query,
    format: "jsonv2",
    countrycodes: "in",
    limit: String(NOMINATIM_LIMIT),
    addressdetails: "1",
  });

  const response = await fetchImpl(`${NOMINATIM_SEARCH_URL}?${params.toString()}`, {
    headers: {
      "User-Agent": userAgent,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const hint =
      response.status === 403 || response.status === 429
        ? " Check that NOMINATIM_USER_AGENT is a real app name with a reachable contact (OpenStreetMap blocks example.com/example.org addresses) and that requests stay under 1/second."
        : "";
    throw new Error(`Nominatim search failed with HTTP ${response.status}.${hint}`);
  }

  const data = (await response.json()) as unknown;
  if (!Array.isArray(data)) {
    throw new Error("Nominatim search returned an unexpected response.");
  }

  const rawResults = data as NominatimResult[];
  // Nominatim often returns both a settlement and its administrative boundary
  // for the same name. Prefer settlements so a city or village is not reported
  // as ambiguous against its own boundary. If there is no settlement, keep all.
  const settlements = rawResults.filter(
    (result) => (result.category ?? result.class) === "place",
  );
  const selected = settlements.length > 0 ? settlements : rawResults;

  const candidates = selected
    .map(parseCandidate)
    .filter((candidate): candidate is LocationCandidate => candidate !== null);

  return dedupeCandidates(candidates);
}

/**
 * Resolve a village name to at most five candidates in India.
 *
 * Returns `single_confident` only when exactly one candidate survives filtering.
 * Otherwise it returns `ambiguous` or `not_found` so the caller can ask the
 * farmer instead of guessing coordinates.
 */
export async function resolveLocation(
  village: string,
  hints: LocationHints = {},
  deps: ResolveLocationDeps = {},
): Promise<ResolveLocationResult> {
  const villageName = village?.trim();
  if (!villageName) {
    return { status: "not_found", candidates: [], location: null };
  }

  const query = buildLocationQuery(villageName, hints);
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const fetchImpl = deps.fetch ?? fetch;
  const cacheDir = deps.cacheDir ?? process.env.GEOCODE_CACHE_DIR ?? DEFAULT_CACHE_DIR;
  const minIntervalMs =
    deps.minIntervalMs ??
    Number(process.env.GEOCODE_MIN_INTERVAL_MS ?? DEFAULT_MIN_INTERVAL_MS) ??
    DEFAULT_MIN_INTERVAL_MS;

  let candidates = readCache(cacheDir, query, now());
  if (candidates === null) {
    await throttle(Number.isFinite(minIntervalMs) ? minIntervalMs : DEFAULT_MIN_INTERVAL_MS, now, sleep);
    candidates = await searchNominatim(query, fetchImpl);
    writeCache(cacheDir, query, candidates, now());
  }

  const filtered = hints.state
    ? candidates.filter((candidate) => matchesState(candidate.state, hints.state!))
    : candidates;

  if (filtered.length === 0) {
    return { status: "not_found", candidates: [], location: null };
  }
  if (filtered.length === 1) {
    return { status: "single_confident", candidates: filtered, location: filtered[0]! };
  }
  return { status: "ambiguous", candidates: filtered, location: null };
}
