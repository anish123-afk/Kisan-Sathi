import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import getCoordinates from "../agent/tools/get_coordinates";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const pune = {
  lat: "18.5204",
  lon: "73.8567",
  type: "city",
  class: "place",
  category: "place",
  name: "Pune",
  display_name: "Pune, Maharashtra, India",
  address: { city: "Pune", state_district: "Pune", state: "Maharashtra" },
};

describe("get_coordinates tool", () => {
  let cacheDir: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    cacheDir = mkdtempSync(path.join(tmpdir(), "get-coordinates-test-"));
    process.env.NOMINATIM_USER_AGENT = "KisanSaathi-test/1.0 (test@example.com)";
    process.env.GEOCODE_CACHE_DIR = cacheDir;
    process.env.GEOCODE_MIN_INTERVAL_MS = "0";
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(cacheDir, { recursive: true, force: true });
    delete process.env.NOMINATIM_USER_AGENT;
    delete process.env.GEOCODE_CACHE_DIR;
    delete process.env.GEOCODE_MIN_INTERVAL_MS;
  });

  it("returns status and candidates without guessing", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse([
        pune,
        { ...pune, lat: "17.6805", lon: "74.0183", address: { city: "Pune", state_district: "Satara", state: "Maharashtra" } },
      ]),
    );

    const result = await (getCoordinates.execute as Function)(
      { village: "Pune", district: "Pune" },
      {},
    );

    expect(result.status).toBe("ambiguous");
    expect(result.candidates).toHaveLength(2);
    expect(result.candidates[0]).toMatchObject({ name: "Pune", state: "Maharashtra" });

    const url = String((fetchMock.mock.calls[0] as [string])[0]);
    expect(new URL(url).searchParams.get("q")).toBe("Pune");
  });

  it("sends the configured User-Agent", async () => {
    fetchMock.mockResolvedValue(jsonResponse([pune]));

    await (getCoordinates.execute as Function)({ village: "Pune" }, {});

    const init = (fetchMock.mock.calls[0] as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe(
      "KisanSaathi-test/1.0 (test@example.com)",
    );
  });

  it("surfaces a missing User-Agent as a clear error", async () => {
    delete process.env.NOMINATIM_USER_AGENT;

    await expect(
      (getCoordinates.execute as Function)({ village: "Pune" }, {}),
    ).rejects.toThrow(/NOMINATIM_USER_AGENT/);
  });
});
