import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildLocationQuery, resolveLocation } from "../agent/lib/geocode";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function nominatim(overrides: Record<string, unknown> = {}) {
  return {
    lat: "18.5204",
    lon: "73.8567",
    type: "city",
    class: "place",
    category: "place",
    name: "Pune",
    display_name: "Pune, Maharashtra, India",
    address: { city: "Pune", state_district: "Pune", state: "Maharashtra" },
    ...overrides,
  };
}

describe("buildLocationQuery", () => {
  it("joins the village with optional hints and drops duplicates", () => {
    expect(
      buildLocationQuery("Pune", { taluka: "Haveli", district: "Pune", state: "Maharashtra" }),
    ).toBe("Pune, Haveli, Maharashtra");
  });
});

describe("resolveLocation", () => {
  let cacheDir: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    cacheDir = mkdtempSync(path.join(tmpdir(), "geocode-test-"));
    process.env.NOMINATIM_USER_AGENT = "KisanSaathi-test/1.0 (test@example.com)";
    fetchMock = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(cacheDir, { recursive: true, force: true });
    delete process.env.NOMINATIM_USER_AGENT;
  });

  const call = (village: string, hints = {}, mock = fetchMock) =>
    resolveLocation(village, hints, {
      fetch: mock as unknown as typeof fetch,
      cacheDir,
      minIntervalMs: 0,
      now: () => 1_800_000_000_000,
    });

  it("returns single_confident and sends the required Nominatim parameters", async () => {
    fetchMock.mockResolvedValue(jsonResponse([nominatim()]));

    const result = await call("Pune");

    expect(result.status).toBe("single_confident");
    expect(result.candidates).toEqual([
      {
        name: "Pune",
        district: "Pune",
        state: "Maharashtra",
        lat: 18.5204,
        lon: 73.8567,
        type: "city",
      },
    ]);
    if (result.status !== "single_confident") throw new Error("unreachable");
    expect(result.location.name).toBe("Pune");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const params = new URL(url).searchParams;
    expect(url.startsWith("https://nominatim.openstreetmap.org/search?")).toBe(true);
    expect(params.get("format")).toBe("jsonv2");
    expect(params.get("countrycodes")).toBe("in");
    expect(params.get("limit")).toBe("5");
    expect(params.get("addressdetails")).toBe("1");
    expect(params.get("q")).toBe("Pune");
    expect((init.headers as Record<string, string>)["User-Agent"]).toContain("KisanSaathi-test");
  });

  it("rejects results outside India and reports not_found", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse([nominatim({ lat: "40.7128", lon: "-74.006", address: { city: "New York" } })]),
    );

    const result = await call("Pune");

    expect(result.status).toBe("not_found");
    expect(result.candidates).toEqual([]);
  });

  it("rejects a result from a different state than the hint", async () => {
    fetchMock.mockResolvedValue(jsonResponse([nominatim()]));

    const result = await call("Pune", { state: "Karnataka" });

    expect(result.status).toBe("not_found");
  });

  it("returns ambiguous instead of guessing when several places match", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse([
        nominatim(),
        nominatim({
          lat: "17.6805",
          lon: "74.0183",
          name: "Pune",
          address: { city: "Pune", state_district: "Satara", state: "Maharashtra" },
        }),
      ]),
    );

    const result = await call("Pune");

    expect(result.status).toBe("ambiguous");
    expect(result.candidates).toHaveLength(2);
    expect(result.location).toBeNull();
  });

  it("prefers a settlement over its own administrative boundary", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse([
        nominatim(),
        nominatim({
          lat: "18.6448",
          lon: "73.9224",
          type: "administrative",
          category: "boundary",
          class: "boundary",
        }),
      ]),
    );

    const result = await call("Pune", { state: "Maharashtra" });

    expect(result.status).toBe("single_confident");
    expect(result.candidates).toHaveLength(1);
  });

  it("caches results on disk by query", async () => {
    fetchMock.mockResolvedValue(jsonResponse([nominatim()]));

    await call("Pune");
    await call("Pune");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails clearly when NOMINATIM_USER_AGENT is missing", async () => {
    delete process.env.NOMINATIM_USER_AGENT;

    await expect(call("Pune")).rejects.toThrow(/NOMINATIM_USER_AGENT is not set/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
