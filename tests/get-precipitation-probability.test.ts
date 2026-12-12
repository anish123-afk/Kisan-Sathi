import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import getPrecipitationProbability from "../agent/tools/get_precipitation_probability";

const PUNE = {
  lat: "18.5204",
  lon: "73.8567",
  type: "city",
  class: "place",
  category: "place",
  name: "Pune",
  display_name: "Pune, Maharashtra, India",
  address: { city: "Pune", state_district: "Pune", state: "Maharashtra" },
};

const SATARA = {
  ...PUNE,
  lat: "17.6805",
  lon: "74.0183",
  address: { city: "Pune", state_district: "Satara", state: "Maharashtra" },
};

const START_MS = Date.parse("2026-12-12T00:00:00+05:30");
const NOW_MS = Date.parse("2026-12-12T10:00:00+05:30");
const HOURS = Array.from({ length: 72 }, (_, index) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(START_MS + index * 3_600_000));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
});

const METADATA = {
  last_run_availability_time: Date.parse("2026-12-12T03:00:00+05:30") / 1000,
  last_run_initialisation_time: Date.parse("2026-12-12T00:00:00+05:30") / 1000,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function forecastBody(probabilities: Array<number | null>) {
  return {
    hourly: {
      time: HOURS,
      precipitation_probability: probabilities,
      precipitation: HOURS.map(() => 0.2),
    },
  };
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

describe("get_precipitation_probability tool", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = mkdtempSync(path.join(tmpdir(), "precipitation-test-"));
    process.env.NOMINATIM_USER_AGENT = "KisanSaathi-test/1.0 (test@example.com)";
    process.env.GEOCODE_CACHE_DIR = cacheDir;
    process.env.GEOCODE_MIN_INTERVAL_MS = "0";
    vi.useFakeTimers({ now: new Date(NOW_MS) });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rmSync(cacheDir, { recursive: true, force: true });
    delete process.env.NOMINATIM_USER_AGENT;
    delete process.env.GEOCODE_CACHE_DIR;
    delete process.env.GEOCODE_MIN_INTERVAL_MS;
  });

  it("returns steps, maxima, and Asia/Kolkata timestamps", async () => {
    const mock = stubFetch((url) => {
      if (url.includes("nominatim")) return jsonResponse([PUNE]);
      if (url.includes("/v1/forecast")) {
        return jsonResponse(forecastBody(HOURS.map((_, index) => index)));
      }
      if (url.includes("static/meta.json")) return jsonResponse(METADATA);
      throw new Error(`unexpected URL ${url}`);
    });

    const result = await (getPrecipitationProbability.execute as Function)(
      { village: "Pune" },
      {},
    );

    expect(result.status).toBe("ok");
    expect(result.model).toBe("ecmwf_ifs025");
    expect(result.location).toMatchObject({ name: "Pune", state: "Maharashtra" });
    expect(result.forecast_issued_at).toBe("2026-12-12T03:00:00+05:30");
    expect(result.forecast_initialised_at).toBe("2026-12-12T00:00:00+05:30");
    expect(result.fetched_at).toBe("2026-12-12T10:00:00+05:30");
    expect(result.steps).toHaveLength(72);
    expect(result.steps[0]).toEqual({
      time: "2026-12-12T00:00",
      rain_probability_pct: 0,
      rain_mm: 0.2,
    });
    expect(result.rain_next_6h_max_pct).toBe(15);
    expect(result.rain_next_24h_max_pct).toBe(33);

    const urls = urlsOf(mock);
    const forecastUrl = urls.find((url) => url.includes("/v1/forecast"));
    expect(forecastUrl).toBeDefined();
    const params = new URL(forecastUrl!).searchParams;
    expect(params.get("models")).toBe("ecmwf_ifs025");
    expect(params.get("hourly")).toBe("precipitation_probability,precipitation");
    expect(params.get("timezone")).toBe("Asia/Kolkata");
    expect(params.get("forecast_days")).toBe("3");
    expect(urls.some((url) => url.endsWith("/data/ecmwf_ifs025/static/meta.json"))).toBe(true);
  });

  it("stops and returns candidates when the village is ambiguous", async () => {
    const mock = stubFetch((url) => {
      if (url.includes("nominatim")) return jsonResponse([PUNE, SATARA]);
      throw new Error(`unexpected URL ${url}`);
    });

    const result = await (getPrecipitationProbability.execute as Function)(
      { village: "Pune" },
      {},
    );

    expect(result.status).toBe("ambiguous");
    expect(result.candidates).toHaveLength(2);
    expect(urlsOf(mock).some((url) => url.includes("/v1/forecast"))).toBe(false);
  });

  it("reports not_found without calling the weather API", async () => {
    const mock = stubFetch((url) => {
      if (url.includes("nominatim")) {
        return jsonResponse([{ ...PUNE, lat: "40.7", lon: "-74" }]);
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const result = await (getPrecipitationProbability.execute as Function)(
      { village: "Pune" },
      {},
    );

    expect(result.status).toBe("not_found");
    expect(result.candidates).toEqual([]);
    expect(urlsOf(mock).some((url) => url.includes("/v1/forecast"))).toBe(false);
  });

  it("keeps the forecast when the metadata call fails", async () => {
    stubFetch((url) => {
      if (url.includes("nominatim")) return jsonResponse([PUNE]);
      if (url.includes("/v1/forecast")) {
        return jsonResponse(forecastBody(HOURS.map((_, index) => index)));
      }
      if (url.includes("static/meta.json")) return jsonResponse({ error: true }, 500);
      throw new Error(`unexpected URL ${url}`);
    });

    const result = await (getPrecipitationProbability.execute as Function)(
      { village: "Pune" },
      {},
    );

    expect(result.status).toBe("ok");
    expect(result.forecast_issued_at).toBeNull();
    expect(result.forecast_initialised_at).toBeNull();
    expect(result.notes.join(" ")).toMatch(/metadata/i);
    expect(result.steps).toHaveLength(72);
  });

  it("tries the fallback model when probability values are null", async () => {
    const mock = stubFetch((url) => {
      if (url.includes("nominatim")) return jsonResponse([PUNE]);
      if (url.includes("/v1/forecast")) {
        const model = new URL(url).searchParams.get("models");
        if (model === "ecmwf_ifs025") {
          return jsonResponse(forecastBody(HOURS.map(() => null)));
        }
        if (model === "gfs_global") {
          return jsonResponse(forecastBody(HOURS.map((_, index) => Math.min(index, 60))));
        }
        throw new Error(`unexpected model ${model}`);
      }
      if (url.includes("/data/ncep_gfs025/static/meta.json")) return jsonResponse(METADATA);
      if (url.includes("static/meta.json")) return jsonResponse(METADATA);
      throw new Error(`unexpected URL ${url}`);
    });

    const result = await (getPrecipitationProbability.execute as Function)(
      { village: "Pune" },
      {},
    );

    expect(result.status).toBe("ok");
    expect(result.model).toBe("gfs_global");
    expect(result.location.name).toBe("Pune");
    expect(result.notes.join(" ")).toMatch(/fallback/i);
    expect(
      urlsOf(mock).some((url) => url.endsWith("/data/ncep_gfs025/static/meta.json")),
    ).toBe(true);
  });

  it("says probability data is unavailable when every model returns nulls", async () => {
    stubFetch((url) => {
      if (url.includes("nominatim")) return jsonResponse([PUNE]);
      if (url.includes("/v1/forecast")) return jsonResponse(forecastBody(HOURS.map(() => null)));
      if (url.includes("static/meta.json")) return jsonResponse(METADATA);
      throw new Error(`unexpected URL ${url}`);
    });

    const result = await (getPrecipitationProbability.execute as Function)(
      { village: "Pune" },
      {},
    );

    expect(result.status).toBe("no_probability_data");
    expect(result.model).toBeNull();
    expect(result.rain_next_6h_max_pct).toBeNull();
    expect(result.rain_next_24h_max_pct).toBeNull();
    expect(result.notes).toHaveLength(2);
  });
});
