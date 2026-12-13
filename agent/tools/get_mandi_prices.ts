import { defineTool } from "eve/tools";
import { z } from "zod";
import { fetchMandiPrices } from "../lib/mandi-prices";

export default defineTool({
  description:
    "Get official daily mandi (market) prices from data.gov.in (Agmarknet) for a crop. " +
    "Prices are Rs per quintal and may be 1-3 days old: always report each record's age_days " +
    "and arrival_date. Never invent a price if status is no_records or error.",
  inputSchema: z.object({
    commodity: z.string().describe("Crop, e.g. Tomato, Onion"),
    state: z.string().optional().describe("e.g. Maharashtra"),
    district: z.string().optional(),
    market: z.string().optional(),
    variety: z.string().optional(),
    grade: z.string().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  execute: async (input) => fetchMandiPrices(input),
});