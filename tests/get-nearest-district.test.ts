import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import districtCoordinatesJson from "../config/district_coordinates.json";
import getNearestDistrict, { haversineKm } from "../agent/tools/get_nearest_district";

type DistrictMap = Record<string, { latitude: number; longitude: number }>;
const DISTRICT_COORDS = districtCoordinatesJson as DistrictMap;

const PUNE_CITY = {
  lat: "18.5204",
  lon: "73.8567",
  type: "city",
  class: "place",
  category: "place",
  name: "Pune",
  display_name: "Pune, Maharashtra, India",
  address: { city: "Pune", state_district: "Pune", state: "Maharashtra" },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init);
  });
  vi.stubGlobal("fetch", mock as unknown as typeof fetch);
  return mock;
}

const urlsOf = (mock: ReturnType<typeof vi.fn>): string[] =>
  mock.mock.calls.map((call) => String(call[0]));

const osrmUrlsOf = (mock: ReturnType<typeof vi.fn>): string[] =>
  urlsOf(mock).filter((url) => url.includes("router.project-osrm.org"));

const call = (input: Record<string, unknown>) =>
  (getNearestDistrict.execute as Function)(input, {});

describe("get_nearest_district tool", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = mkdtempSync(path.join(tmpdir(), "get-nearest-district-test-"));
    process.env.NOMINATIM_USER_AGENT = "KisanSaathi-test/1.0 (test@example.com)";
    process.env.OSRM_USER_AGENT = "KisanSaathi-osrm-test/1.0 (test@example.com)";
    process.env.GEOCODE_CACHE_DIR = cacheDir;
    process.env.GEOCODE_MIN_INTERVAL_MS = "0";
    process.env.OSRM_MIN_INTERVAL_MS = "0";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(cacheDir, { recursive: true, force: true });
    delete process.env.NOMINATIM_USER_AGENT;
    delete process.env.OSRM_USER_AGENT;
    delete process.env.GEOCODE_CACHE_DIR;
    delete process.env.GEOCODE_MIN_INTERVAL_MS;
    delete process.env.OSRM_MIN_INTERVAL_MS;
  });

  it("keeps the existing behaviour when candidate_districts is omitted", async () => {
    const fetchMock = stubFetch(() => {
      throw new Error("fetch should not be called for an exact district match");
    });

    const result = await call({ location: "Pune" });

    expect(result).toEqual({
      status: "ok",
      district: "Pune",
      distance_km: 0,
      matched_exact: true,
      source: "exact_match",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns the nearest candidate using OSRM for only the 3 closest districts", async () => {
    const fetchMock = stubFetch((url) => {
      if (url.includes("nominatim")) return jsonResponse([PUNE_CITY]);
      if (url.includes("router.project-osrm.org")) {
        // Pune district, Satara, and Mumbai are the 3 closest by straight line.
        if (url.includes("73.993,18.585")) return jsonResponse({ routes: [{ distance: 20_000 }] });
        if (url.includes("74.118,17.741")) return jsonResponse({ routes: [{ distance: 90_000 }] });
        if (url.includes("72.856,18.957")) return jsonResponse({ routes: [{ distance: 130_000 }] });
        throw new Error(`unexpected OSRM URL ${url}`);
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const result = await call({
      location: "Pune",
      candidate_districts: ["Pune", "Satara", "Solapur", "Mumbai"],
    });

    expect(result).toEqual({
      status: "ok",
      district: "Pune",
      distance_km: 20,
      distance_method: "osrm",
      skipped_candidates: [],
    });

    const osrmUrls = osrmUrlsOf(fetchMock);
    expect(osrmUrls).toHaveLength(3);
    // Solapur is the straight-line farthest, so it must never reach OSRM.
    expect(osrmUrls.some((url) => url.includes("75.469,17.787"))).toBe(false);

    const osrmCall = fetchMock.mock.calls.find((entry) =>
      String(entry[0]).includes("router.project-osrm.org"),
    )!;
    const init = osrmCall[1] as RequestInit;
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe(
      "KisanSaathi-osrm-test/1.0 (test@example.com)",
    );
  });

  it("matches a single candidate case-insensitively after trimming", async () => {
    const fetchMock = stubFetch((url) => {
      if (url.includes("nominatim")) return jsonResponse([PUNE_CITY]);
      if (url.includes("router.project-osrm.org")) {
        if (url.includes("74.118,17.741")) return jsonResponse({ routes: [{ distance: 90_000 }] });
        throw new Error(`unexpected OSRM URL ${url}`);
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const result = await call({
      location: "Pune",
      candidate_districts: ["  sAtArA  "],
    });

    expect(result).toEqual({
      status: "ok",
      district: "Satara",
      distance_km: 90,
      distance_method: "osrm",
      skipped_candidates: [],
    });
    expect(osrmUrlsOf(fetchMock)).toHaveLength(1);
  });

  it("returns no_candidate_in_config without guessing when nothing matches", async () => {
    const fetchMock = stubFetch(() => {
      throw new Error("fetch should not be called when no candidate is in the config");
    });

    const result = await call({
      location: "Pune",
      candidate_districts: ["Atlantis", "  Gotham "],
    });

    expect(result).toEqual({
      status: "no_candidate_in_config",
      district: null,
      distance_km: null,
      distance_method: null,
      skipped_candidates: ["Atlantis", "Gotham"],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to straight-line distance when OSRM is down", async () => {
    stubFetch((url) => {
      if (url.includes("nominatim")) return jsonResponse([PUNE_CITY]);
      if (url.includes("router.project-osrm.org")) return jsonResponse({ message: "down" }, 503);
      throw new Error(`unexpected URL ${url}`);
    });

    const result = await call({
      location: "Pune",
      candidate_districts: ["Satara", "Pune"],
    });

    const pune = DISTRICT_COORDS.Pune!;
    const expectedKm = Number(
      haversineKm(18.5204, 73.8567, pune.latitude, pune.longitude).toFixed(2),
    );

    expect(result).toEqual({
      status: "ok",
      district: "Pune",
      distance_km: expectedKm,
      distance_method: "straight_line",
      skipped_candidates: [],
    });
  });
});
