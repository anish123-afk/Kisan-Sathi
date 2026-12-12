import { defineTool } from "eve/tools";
import { z } from "zod";

import { resolveLocation } from "../lib/geocode";

export default defineTool({
  description:
    "Find the coordinates of an Indian village using OpenStreetMap Nominatim. Returns status single_confident with candidates, or ambiguous/not_found with the candidates found. Call this before any location-based weather lookup. Never guess coordinates: when the status is ambiguous or not_found, ask the farmer which place they mean instead of picking one.",
  inputSchema: z.object({
    village: z.string().min(1).describe("Village, town, or city name as the farmer said it"),
    taluka: z.string().min(1).optional().describe("Taluka or tehsil, if known"),
    district: z.string().min(1).optional().describe("District, if known"),
    state: z.string().min(1).optional().describe("State, if known"),
  }),
  async execute({ village, taluka, district, state }) {
    const { status, candidates } = await resolveLocation(village, { taluka, district, state });
    return { status, candidates };
  },
});
