const RESOURCE_ID = "9ef84268-d588-465a-a308-a864a43d0070";
const BASE_URL = `https://api.data.gov.in/resource/${RESOURCE_ID}`;
const TIMEOUT_MS = 10_000;
const CACHE_MS = 60 * 60 * 1000; // 1 hour

export type MandiQuery = {
  state?: string;
  district?: string;
  market?: string;
  commodity?: string;
  variety?: string;
  grade?: string;
  limit?: number;
  offset?: number;
};

export type MandiPrice = {
  source_type: "govt_portal";
  state: string | null;
  district: string | null;
  market: string | null;
  commodity: string | null;
  variety: string | null;
  grade: string | null;
  arrival_date: string | null; // ISO yyyy-mm-dd
  age_days: number | null;     // days before today (Asia/Kolkata)
  price_min: number | null;
  price_max: number | null;
  price_modal: number | null;
  unit: "per_quintal";         // verify against a real response (see notes)
};

export type MandiResult =
  | {
      status: "ok" | "no_records";
      query: MandiQuery;
      records: MandiPrice[];
      total: number | null;
      latest_arrival_date: string | null;
      dataset_updated_at: string | null; // raw value from the API
      fetched_at: string;
      note?: string;
    }
  | {
      status: "error";
      error:
        | "missing_api_key"
        | "bad_request"
        | "forbidden"
        | "http_error"
        | "network_error"
        | "bad_response";
      message: string;
      fetched_at: string;
    };

const cache = new Map<string, { at: number; value: MandiResult }>();

const titleCase = (s: string) =>
  s.trim().toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());

const toNumber = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : null;
};

// Accepts "dd/mm/yyyy" or "yyyy-mm-dd"; returns ISO yyyy-mm-dd or null.
export function parseArrivalDate(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  let m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

// Today's date in Asia/Kolkata as yyyy-mm-dd (never trust the model's date).
function todayIST(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
}

function daysBetween(isoFrom: string, isoTo: string): number {
  const a = Date.UTC(+isoFrom.slice(0, 4), +isoFrom.slice(5, 7) - 1, +isoFrom.slice(8, 10));
  const b = Date.UTC(+isoTo.slice(0, 4), +isoTo.slice(5, 7) - 1, +isoTo.slice(8, 10));
  return Math.round((b - a) / 86_400_000);
}

export async function fetchMandiPrices(
  query: MandiQuery,
  opts: { fetchImpl?: typeof fetch; now?: Date; apiKey?: string } = {},
): Promise<MandiResult> {
  const now = opts.now ?? new Date();
  const fetched_at = now.toISOString();
  const apiKey = opts.apiKey ?? process.env.DATA_GOV_IN_API_KEY;
  const fetchImpl = opts.fetchImpl ?? fetch;

  if (!apiKey) {
    return {
      status: "error",
      error: "missing_api_key",
      message: "DATA_GOV_IN_API_KEY is not set.",
      fetched_at,
    };
  }

  const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
  const offset = Math.max(query.offset ?? 0, 0);

  const params = new URLSearchParams({
    "api-key": apiKey,
    format: "json",
    limit: String(limit),
    offset: String(offset),
  });
  if (query.state) params.set("filters[state.keyword]", titleCase(query.state));
  if (query.district) params.set("filters[district]", titleCase(query.district));
  if (query.market) params.set("filters[market]", titleCase(query.market));
  if (query.commodity) params.set("filters[commodity]", titleCase(query.commodity));
  if (query.variety) params.set("filters[variety]", titleCase(query.variety));
  if (query.grade) params.set("filters[grade]", query.grade.trim());

  // Cache key excludes the api key.
  const cacheKey = params.toString().replace(/api-key=[^&]*&?/, "");
  const hit = cache.get(cacheKey);
  if (hit && now.getTime() - hit.at < CACHE_MS) return hit.value;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetchImpl(`${BASE_URL}?${params.toString()}`, { signal: controller.signal });
  } catch (e) {
    return {
      status: "error",
      error: "network_error",
      message: e instanceof Error ? e.message : "Network error",
      fetched_at,
    };
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 400)
    return { status: "error", error: "bad_request", message: "data.gov.in rejected the query (400).", fetched_at };
  if (res.status === 403)
    return { status: "error", error: "forbidden", message: "data.gov.in refused the API key (403).", fetched_at };
  if (!res.ok)
    return { status: "error", error: "http_error", message: `data.gov.in returned HTTP ${res.status}.`, fetched_at };

  let body: any;
  try {
    body = await res.json();
  } catch {
    return { status: "error", error: "bad_response", message: "Response was not valid JSON.", fetched_at };
  }
  if (!body || !Array.isArray(body.records)) {
    return { status: "error", error: "bad_response", message: "Response had no 'records' array.", fetched_at };
  }

  const today = todayIST(now);
  const records: MandiPrice[] = body.records
    .map((r: any): MandiPrice => {
      const iso = parseArrivalDate(r.arrival_date);
      return {
        source_type: "govt_portal",
        state: r.state ?? null,
        district: r.district ?? null,
        market: r.market ?? null,
        commodity: r.commodity ?? null,
        variety: r.variety ?? null,
        grade: r.grade ?? null,
        arrival_date: iso,
        age_days: iso ? daysBetween(iso, today) : null,
        price_min: toNumber(r.min_price),
        price_max: toNumber(r.max_price),
        price_modal: toNumber(r.modal_price),
        unit: "per_quintal",
      };
    })
    .sort((a: MandiPrice, b: MandiPrice) => (b.arrival_date ?? "").localeCompare(a.arrival_date ?? ""));

  const result: MandiResult = {
    status: records.length ? "ok" : "no_records",
    query,
    records,
    total: toNumber(body.total),
    latest_arrival_date: records.find((r) => r.arrival_date)?.arrival_date ?? null,
    dataset_updated_at: body.updated_date ?? null,
    fetched_at,
    ...(records.length
      ? {}
      : {
          note:
            "No records for this filter. The market may not have reported, or the name may be spelled differently (try the district or a nearby market). Do not invent a price.",
        }),
  };

  cache.set(cacheKey, { at: now.getTime(), value: result });
  return result;
}