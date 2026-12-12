import { readFileSync } from "node:fs";
import path from "node:path";

import { defineTool } from "eve/tools";
import { z } from "zod";

import cropWaterFallbackJson from "../../config/crop-water.json";
import thresholdsFallbackJson from "../../config/thresholds.json";

const TIMEZONE = "Asia/Kolkata";
const CROP_WATER_CONFIG_PATH = path.join("config", "crop-water.json");
const THRESHOLDS_CONFIG_PATH = path.join("config", "thresholds.json");
const MAX_DAYS_SINCE_IRRIGATION = 60;

const GROWTH_STAGES = [
  "nursery",
  "transplanting",
  "vegetative",
  "flowering",
  "fruiting_or_bulbing",
  "pre_harvest",
] as const;

const IRRIGATION_METHODS = ["drip", "flood", "furrow", "sprinkler"] as const;
const SOIL_OBSERVATIONS = ["dry", "moist", "wet", "unknown"] as const;

type GrowthStage = (typeof GROWTH_STAGES)[number];
type IrrigationMethod = (typeof IRRIGATION_METHODS)[number];
type SoilObservation = (typeof SOIL_OBSERVATIONS)[number];
type Season = "kharif" | "rabi" | "summer";
type IrrigationStatus = "overdue" | "due" | "not_due" | null;
type IrrigationSuggestion =
  | "irrigate_today"
  | "light_irrigation"
  | "wait"
  | "recheck_evening"
  | "ask_more_info";
type IntervalKind = "stage" | "method" | "season" | "default";

interface IntervalRule {
  min_days: number;
  max_days: number;
  depth_mm?: number | null;
  source?: string;
}

interface PreHarvestRule {
  force_wait?: boolean;
  days_before_harvest?: number;
  reason?: string;
}

interface CropConfig {
  display_name?: string;
  source?: string;
  aliases?: string[];
  default?: IntervalRule;
  stages?: Record<string, IntervalRule>;
  methods?: Record<string, IntervalRule>;
  seasons?: Record<string, IntervalRule>;
  pre_harvest?: PreHarvestRule;
}

interface CropWaterConfig {
  version?: number;
  note?: string;
  resolution_order?: string[];
  aliases?: Record<string, string>;
  crops: Record<string, CropConfig>;
}

interface RainThresholds {
  very_high_next_6h_pct: number;
  high_next_24h_pct: number;
  low_next_24h_pct: number;
}

interface ThresholdsConfig {
  version?: number;
  rain?: RainThresholds;
  notes?: Record<string, string>;
}

interface KolkataDate {
  iso: string;
  year: number;
  month: number;
  day: number;
}

interface DateParts {
  year: number;
  month: number;
  day: number;
}

interface LastIrrigationResult {
  days: number | null;
  source: "date" | "days" | null;
  error: string | null;
  missing: string | null;
  note: string | null;
}

interface IntervalMatch {
  rule: IntervalRule;
  kind: IntervalKind;
  key: string;
}

export interface IrrigationStatusResult {
  today: string;
  season: Season;
  days_since_last_irrigation: number | null;
  interval_days: { min: number; max: number } | null;
  status: IrrigationStatus;
  suggestion: IrrigationSuggestion;
  reasons: string[];
  depth_mm: number | null;
  config_source: string | null;
  missing_inputs: string[];
}

const cropWaterFallback = cropWaterFallbackJson as unknown as CropWaterConfig;
const thresholdsFallback = thresholdsFallbackJson as unknown as ThresholdsConfig;

/**
 * Read an editable JSON config from the project root. The bundled copy keeps
 * the tool working when the deployment runtime does not include config files.
 */
function loadJsonConfig<T>(relativePath: string, fallback: T): T {
  try {
    const raw = readFileSync(path.join(process.cwd(), relativePath), "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function todayInKolkata(now = new Date()): KolkataDate {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);

  const get = (type: string): number => {
    const value = parts.find((part) => part.type === type)?.value;
    return value === undefined ? Number.NaN : Number(value);
  };

  const year = get("year");
  const month = get("month");
  const day = get("day");
  const pad = (value: number): string => String(value).padStart(2, "0");

  return {
    iso: `${year}-${pad(month)}-${pad(day)}`,
    year,
    month,
    day,
  };
}

function parseIsoDate(value: string): DateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day };
}

function dayStamp(parts: DateParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

function seasonForMonth(month: number): Season {
  if (month >= 6 && month <= 10) return "kharif";
  if (month >= 11 || month <= 3) return "rabi";
  return "summer";
}

function resolveLastIrrigation(
  input: {
    last_irrigated_date?: string;
    days_since_last?: number;
  },
  today: KolkataDate,
): LastIrrigationResult {
  if (input.last_irrigated_date !== undefined) {
    const last = parseIsoDate(input.last_irrigated_date);
    if (last === null) {
      return {
        days: null,
        source: null,
        error: `last_irrigated_date "${input.last_irrigated_date}" is not a valid calendar date.`,
        missing: "valid last_irrigated_date",
        note: null,
      };
    }

    const days = Math.round(
      (dayStamp(today) - dayStamp(last)) / (24 * 60 * 60 * 1000),
    );

    if (days < 0) {
      return {
        days: null,
        source: null,
        error: `last_irrigated_date ${input.last_irrigated_date} is in the future; today is ${today.iso} in Asia/Kolkata.`,
        missing: "last_irrigated_date not in the future",
        note: null,
      };
    }

    if (days > MAX_DAYS_SINCE_IRRIGATION) {
      return {
        days: null,
        source: null,
        error: `last_irrigated_date ${input.last_irrigated_date} is ${days} days before today (${today.iso}), beyond the ${MAX_DAYS_SINCE_IRRIGATION}-day limit.`,
        missing: `last_irrigated_date within ${MAX_DAYS_SINCE_IRRIGATION} days`,
        note: null,
      };
    }

    return {
      days,
      source: "date",
      error: null,
      missing: null,
      note:
        input.days_since_last === undefined
          ? null
          : `Both last_irrigated_date and days_since_last were provided; used the date (${days} days).`,
    };
  }

  if (input.days_since_last !== undefined) {
    if (
      !Number.isInteger(input.days_since_last) ||
      input.days_since_last < 0
    ) {
      return {
        days: null,
        source: null,
        error: "days_since_last must be a whole number of zero or more.",
        missing: "valid days_since_last",
        note: null,
      };
    }

    if (input.days_since_last > MAX_DAYS_SINCE_IRRIGATION) {
      return {
        days: null,
        source: null,
        error: `days_since_last ${input.days_since_last} is beyond the ${MAX_DAYS_SINCE_IRRIGATION}-day limit.`,
        missing: `days_since_last within ${MAX_DAYS_SINCE_IRRIGATION} days`,
        note: null,
      };
    }

    return {
      days: input.days_since_last,
      source: "days",
      error: null,
      missing: null,
      note: null,
    };
  }

  return {
    days: null,
    source: null,
    error: null,
    missing: "last_irrigated_date or days_since_last",
    note: null,
  };
}

function normalizeCropName(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[._/\\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function findCropKey(input: string, config: CropWaterConfig): string | null {
  const crops = config.crops ?? {};
  const query = normalizeCropName(input);

  for (const [key, crop] of Object.entries(crops)) {
    if (normalizeCropName(key) === query) return key;
    if ((crop.aliases ?? []).some((alias) => normalizeCropName(alias) === query)) {
      return key;
    }
  }

  for (const [alias, canonical] of Object.entries(config.aliases ?? {})) {
    if (normalizeCropName(alias) === query && crops[canonical] !== undefined) {
      return canonical;
    }
  }

  return null;
}

function isIntervalRule(value: unknown): value is IntervalRule {
  if (value === null || typeof value !== "object") return false;
  const rule = value as Record<string, unknown>;
  return (
    typeof rule.min_days === "number" &&
    Number.isFinite(rule.min_days) &&
    rule.min_days >= 0 &&
    typeof rule.max_days === "number" &&
    Number.isFinite(rule.max_days) &&
    rule.max_days >= rule.min_days
  );
}

function isIntervalKind(value: string): value is IntervalKind {
  return value === "stage" || value === "method" || value === "season" || value === "default";
}

function resolutionOrder(config: CropWaterConfig): IntervalKind[] {
  const configured = (config.resolution_order ?? []).filter(isIntervalKind);
  return configured.length > 0
    ? configured
    : ["stage", "method", "season", "default"];
}

function resolveInterval(
  crop: CropConfig,
  stage: GrowthStage | undefined,
  method: IrrigationMethod | undefined,
  season: Season,
  order: IntervalKind[],
): IntervalMatch | null {
  const candidates: Partial<
    Record<IntervalKind, { rule: IntervalRule | undefined; key: string }>
  > = {
    stage:
      stage === undefined
        ? undefined
        : { rule: crop.stages?.[stage], key: stage },
    method:
      method === undefined
        ? undefined
        : { rule: crop.methods?.[method], key: method },
    season: { rule: crop.seasons?.[season], key: season },
    default: { rule: crop.default, key: "default" },
  };

  for (const kind of order) {
    const candidate = candidates[kind];
    if (candidate?.rule !== undefined && isIntervalRule(candidate.rule)) {
      return { rule: candidate.rule, kind, key: candidate.key };
    }
  }

  return null;
}

function resolveDepth(
  crop: CropConfig,
  match: IntervalMatch,
  method: IrrigationMethod | undefined,
  season: Season,
): number | null {
  const entries: Array<IntervalRule | undefined> = [
    match.rule,
    method === undefined ? undefined : crop.methods?.[method],
    crop.seasons?.[season],
    crop.default,
  ];

  for (const entry of entries) {
    if (
      entry !== undefined &&
      Object.prototype.hasOwnProperty.call(entry, "depth_mm")
    ) {
      const depth = entry.depth_mm;
      return typeof depth === "number" && Number.isFinite(depth) && depth >= 0
        ? depth
        : null;
    }
  }

  return null;
}

function computeStatus(
  days: number,
  interval: IntervalRule,
): Exclude<IrrigationStatus, null> {
  if (days > interval.max_days) return "overdue";
  if (days < interval.min_days) return "not_due";
  return "due";
}

function statusReason(
  days: number,
  interval: IntervalRule,
  status: Exclude<IrrigationStatus, null>,
): string {
  if (status === "overdue") {
    return `${days} days since the last irrigation is more than the configured maximum of ${interval.max_days} days, so the status is overdue.`;
  }
  if (status === "not_due") {
    return `${days} days since the last irrigation is below the configured minimum of ${interval.min_days} days, so the status is not_due.`;
  }
  return `${days} days since the last irrigation is within the configured range of ${interval.min_days}-${interval.max_days} days, so the status is due.`;
}

function intervalMatchLabel(match: IntervalMatch): string {
  if (match.kind === "stage") return `growth stage "${match.key}"`;
  if (match.kind === "method") return `irrigation method "${match.key}"`;
  if (match.kind === "season") return `season "${match.key}"`;
  return "crop default";
}

function validPercent(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
    ? value
    : null;
}

function resolveRainThresholds(
  config: ThresholdsConfig,
): RainThresholds | null {
  const rain = config.rain;
  if (rain === undefined || rain === null) return null;

  const values = [
    rain.very_high_next_6h_pct,
    rain.high_next_24h_pct,
    rain.low_next_24h_pct,
  ];

  if (
    !values.every(
      (value) =>
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= 100,
    ) ||
    rain.low_next_24h_pct > rain.high_next_24h_pct
  ) {
    return null;
  }

  return rain;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export default defineTool({
  description:
    "Decide whether a crop needs irrigation today. Computes today and days since the last irrigation in Asia/Kolkata from a date or a farmer-reported number of days, derives the kharif/rabi/summer season, and reads crop intervals, depth and pre-harvest rules from config/crop-water.json plus rain thresholds from config/thresholds.json. Pass the rain probabilities from get_precipitation_probability. Never invent a crop interval, depth or threshold; when required config data is missing, or when a schedule is needed but the last-irrigation time is missing, the tool returns ask_more_info.",
  inputSchema: z.object({
    crop: z
      .string()
      .min(1)
      .describe("Crop name as the farmer said it, including Hindi or Marathi names"),
    growth_stage: z
      .enum(GROWTH_STAGES)
      .optional()
      .describe("Growth stage if the farmer mentioned it"),
    irrigation_method: z
      .enum(IRRIGATION_METHODS)
      .optional()
      .describe("Irrigation method if the farmer mentioned it"),
    last_irrigated_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("Last irrigation date in YYYY-MM-DD; use instead of days_since_last"),
    days_since_last: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Whole days since the last irrigation when the farmer said 'N days ago'"),
    soil_observation: z
      .enum(SOIL_OBSERVATIONS)
      .optional()
      .describe("Soil moisture the farmer observed"),
    rain_next_6h_max_pct: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe("Maximum rain probability in the next 6 hours from get_precipitation_probability"),
    rain_next_24h_max_pct: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe("Maximum rain probability in the next 24 hours from get_precipitation_probability"),
  }),
  async execute(input): Promise<IrrigationStatusResult> {
    const today = todayInKolkata();
    const season = seasonForMonth(today.month);
    const config = loadJsonConfig<CropWaterConfig>(
      CROP_WATER_CONFIG_PATH,
      cropWaterFallback,
    );
    const thresholdsConfig = loadJsonConfig<ThresholdsConfig>(
      THRESHOLDS_CONFIG_PATH,
      thresholdsFallback,
    );

    const reasons: string[] = [];
    const missingInputs: string[] = [];
    const last = resolveLastIrrigation(input, today);
    const days = last.days;

    reasons.push(`Today is ${today.iso} in Asia/Kolkata; the season is ${season}.`);

    if (last.error !== null) {
      reasons.push(last.error);
      missingInputs.push(last.missing ?? "valid last irrigation date");
    } else if (last.source === "date") {
      reasons.push(
        `Last irrigation was ${days} days ago (${input.last_irrigated_date}), calculated from the farmer's date.`,
      );
    } else if (last.source === "days") {
      reasons.push(
        `The farmer reported the last irrigation as ${days} days ago.`,
      );
    } else {
      reasons.push(
        "The farmer did not provide a last irrigation date or a number of days since the last irrigation.",
      );
      missingInputs.push("last_irrigated_date or days_since_last");
    }

    if (last.note !== null) reasons.push(last.note);

    const cropKey = findCropKey(input.crop, config);
    const crop = cropKey === null ? undefined : config.crops[cropKey];

    let intervalMatch: IntervalMatch | null = null;
    let status: IrrigationStatus = null;
    let depth: number | null = null;

    if (crop === undefined) {
      reasons.push(
        `No irrigation data for the unknown crop "${input.crop}" exists in config/crop-water.json.`,
      );
      missingInputs.push("crop with data in config/crop-water.json");
    } else {
      intervalMatch = resolveInterval(
        crop,
        input.growth_stage,
        input.irrigation_method,
        season,
        resolutionOrder(config),
      );

      if (intervalMatch === null) {
        reasons.push(
          `No interval in config/crop-water.json matches ${crop.display_name ?? cropKey}, ${input.growth_stage ?? "no growth stage"}, ${input.irrigation_method ?? "no irrigation method"}, and the ${season} season.`,
        );
        missingInputs.push(
          "growth_stage, irrigation_method or season with config data",
        );
      } else {
        const { rule } = intervalMatch;
        reasons.push(
          `Using the ${intervalMatchLabel(intervalMatch)} interval for ${crop.display_name ?? cropKey}: ${rule.min_days}-${rule.max_days} days.`,
        );
        depth = resolveDepth(
          crop,
          intervalMatch,
          input.irrigation_method,
          season,
        );
        if (days !== null) {
          status = computeStatus(days, rule);
          reasons.push(statusReason(days, rule, status));
        }
      }
    }

    const rain6 = validPercent(input.rain_next_6h_max_pct);
    const rain24 = validPercent(input.rain_next_24h_max_pct);

    if (rain6 === null) missingInputs.push("rain_next_6h_max_pct");
    if (rain24 === null) missingInputs.push("rain_next_24h_max_pct");

    const thresholds = resolveRainThresholds(thresholdsConfig);

    if (thresholds === null) {
      reasons.push(
        "The rain thresholds are missing or invalid in config/thresholds.json.",
      );
      missingInputs.push("valid rain thresholds in config/thresholds.json");
    }

    const finish = (suggestion: IrrigationSuggestion): IrrigationStatusResult => ({
      today: today.iso,
      season,
      days_since_last_irrigation: days,
      interval_days:
        intervalMatch === null
          ? null
          : {
              min: intervalMatch.rule.min_days,
              max: intervalMatch.rule.max_days,
            },
      status,
      suggestion,
      reasons,
      depth_mm: depth,
      config_source: crop?.source ?? null,
      missing_inputs: unique(missingInputs),
    });

    if (crop === undefined) {
      reasons.push(
        "The crop is unknown, so ask the farmer to confirm the crop name.",
      );
      return finish("ask_more_info");
    }

    // These two rules do not need a computed schedule, so they win even when
    // the last-irrigation time is missing.
    if (
      input.growth_stage === "pre_harvest" &&
      crop.pre_harvest?.force_wait === true
    ) {
      reasons.push(
        crop.pre_harvest.reason ??
          "The crop's pre-harvest rule says to stop irrigation before harvest.",
      );
      reasons.push(
        "The pre-harvest rule in config/crop-water.json applies, so wait and do not irrigate.",
      );
      return finish("wait");
    }

    if (input.soil_observation === "wet") {
      reasons.push(
        "The farmer observed wet soil, so wait and do not irrigate now.",
      );
      return finish("wait");
    }

    if (
      intervalMatch === null ||
      days === null ||
      thresholds === null
    ) {
      reasons.push(
        "There is not enough reliable information to choose an irrigation action, so ask the farmer for the missing detail.",
      );
      return finish("ask_more_info");
    }

    const veryHigh6h =
      rain6 !== null && rain6 >= thresholds.very_high_next_6h_pct;
    const high24h =
      rain24 !== null && rain24 >= thresholds.high_next_24h_pct;
    const low24h =
      rain24 !== null && rain24 < thresholds.low_next_24h_pct;

    if (rain6 !== null) {
      reasons.push(
        `Rain chance in the next 6 hours peaks at ${rain6}%; the very-high threshold is ${thresholds.very_high_next_6h_pct}%.`,
      );
    }
    if (rain24 !== null) {
      reasons.push(
        `Rain chance in the next 24 hours peaks at ${rain24}%; the low threshold is ${thresholds.low_next_24h_pct}% and the high threshold is ${thresholds.high_next_24h_pct}%.`,
      );
    }

    if (input.soil_observation === "dry") {
      if (veryHigh6h) {
        reasons.push(
          `The soil is dry, but the 6-hour rain chance is at or above the very-high threshold of ${thresholds.very_high_next_6h_pct}%, so recheck the field this evening before irrigating.`,
        );
        return finish("recheck_evening");
      }

      reasons.push(
        rain6 === null
          ? "The soil is dry and no 6-hour rain chance was provided, so irrigate today; recheck if rain becomes likely."
          : `The soil is dry and the 6-hour rain chance is below the very-high threshold of ${thresholds.very_high_next_6h_pct}%, so irrigate today.`,
      );
      return finish("irrigate_today");
    }

    if (input.soil_observation === "unknown") {
      reasons.push(
        "The farmer described soil moisture as unknown, so the decision uses the interval and rain only.",
      );
    }

    if (status === "not_due" && intervalMatch !== null) {
      reasons.push(
        `The crop is not due yet because only ${days} days have passed; wait.`,
      );
      return finish("wait");
    }

    if (status === "overdue") {
      if (high24h || veryHigh6h) {
        reasons.push(
          `The crop is overdue, but rain is likely within the next ${veryHigh6h ? "6" : "24"} hours; recheck the field this evening before irrigating.`,
        );
        return finish("recheck_evening");
      }

      reasons.push(
        low24h
          ? `The crop is overdue and the 24-hour rain chance is below the low threshold of ${thresholds.low_next_24h_pct}%, so irrigate today.`
          : "The crop is overdue and rain is not forecast to be high, so irrigate today.",
      );
      return finish("irrigate_today");
    }

    if (status === "due") {
      if (high24h || veryHigh6h) {
        reasons.push(
          "The crop is due, but rain is likely soon, so wait and recheck after the rain.",
        );
        return finish("wait");
      }

      if (rain24 !== null && !low24h) {
        reasons.push(
          `The crop is due and the 24-hour rain chance is between the low and high thresholds, so recheck the field this evening.`,
        );
        return finish("recheck_evening");
      }

      reasons.push(
        "The crop is due but not overdue and rain is unlikely in the next 24 hours, so light irrigation is enough today.",
      );
      return finish("light_irrigation");
    }

    reasons.push(
      "The tool could not reach a status from the available information.",
    );
    return finish("ask_more_info");
  },
});
