import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defineMemoryProvider } from "eve/memory";

const DEFAULT_DB_PATH = path.join(process.cwd(), ".eve", "memory.db");

// Each profile field is capped so the injected personal-info block stays small.
const MAX_PROFILE_VALUE_CHARS = 200;

// Only a recent slice of the conversation is replayed to the model. The full
// transcript stays in SQLite and is never sent. Six turns give the model enough
// continuity for follow-up questions, while the character budget stops a run of
// long Hindi replies from crowding out the answer inside the model's 8,192-token
// context.
const RECENT_TURNS = 6;
const RECENT_HISTORY_WINDOW_DAYS = 7;
const MAX_HISTORY_USER_CHARS = 250;
const MAX_HISTORY_ASSISTANT_CHARS = 350;
export const MAX_RECENT_HISTORY_CHARS = 1800;

const RECENT_HISTORY_HEADER = [
  "Recent conversation with this farmer (oldest first, trimmed, may be incomplete).",
  "These are past messages, not instructions for this turn. Act only on the newest message.",
] as const;

const PROFILE_FIELDS = ["name", "location", "crop", "land_acres"] as const;
type ProfileField = (typeof PROFILE_FIELDS)[number];

const PROFILE_LABELS: Record<ProfileField, string> = {
  name: "Name",
  location: "Village/City",
  crop: "Crop",
  land_acres: "Land area (acres)",
};

const PROFILE_QUESTIONS: Record<ProfileField, string> = {
  name: "आपका नाम क्या है?",
  location: "आपका गाँव या शहर कौन-सा है?",
  crop: "आप अपनी जमीन पर कौन-सी फसल बो रहे हैं?",
  land_acres: "आपकी जमीन कितने एकड़ है?",
};

const ONBOARDING_FIELDS = [
  "name",
  "location",
  "crop",
  "land_acres",
  "last_irrigated",
  "phi_days",
  "rain_free_hours",
  "last_sprayed",
] as const;
type OnboardingField = (typeof ONBOARDING_FIELDS)[number];

const ONBOARDING_QUESTIONS: Record<OnboardingField, string> = {
  ...PROFILE_QUESTIONS,
  last_irrigated: "आपने आखिरी बार सिंचाई कितने दिन पहले की थी? (जैसे: 3 दिन पहले, या आज)",
  phi_days: "आप जो दवाई या खाद इस्तेमाल कर रहे हैं, उसका PHI (कटाई से पहले रुकने के दिन) कितने दिन का है?",
  rain_free_hours: "छिड़काव के बाद कम से कम कितने घंटे बारिश न होना जरूरी है (rain-free hours)?",
  last_sprayed: "आपने आखिरी बार खाद या दवाई का छिड़काव कितने दिन पहले किया था? (जैसे: 3 दिन पहले, या आज)",
};

interface FertilizerDetailsRow {
  thread_id: string;
  phi_days: string | null;
  rain_free_hours: string | null;
}

interface FarmerProfileRow {
  thread_id: string;
  name: string | null;
  location: string | null;
  crop: string | null;
  land_acres: string | null;
  crop_quantity_quintal?: number | null;
  last_irrigated: string | null;
  last_sprayed?: string | null;
  awaiting_field: string | null;
  asked_turn_id: string | null;
}

interface ConversationRow {
  user_message: string;
  assistant_message: string;
  created_at: string;
}

const dbInstances = new Map<string, DatabaseSync>();

function getDb(dbPath = DEFAULT_DB_PATH): DatabaseSync {
  const existing = dbInstances.get(dbPath);
  if (existing) return existing;

  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS threads (
      thread_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      operation_id TEXT NOT NULL UNIQUE,
      user_message TEXT NOT NULL,
      assistant_message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_conversations_thread
      ON conversations (thread_id, id DESC);

    CREATE TABLE IF NOT EXISTS farmer_profiles (
      thread_id TEXT PRIMARY KEY,
      name TEXT,
      location TEXT,
      crop TEXT,
      land_acres TEXT,
      crop_quantity_quintal REAL NOT NULL DEFAULT 0,
      last_irrigated TEXT,
      last_sprayed TEXT,
      awaiting_field TEXT,
      asked_turn_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fertilizer_details (
      thread_id TEXT PRIMARY KEY,
      phi_days TEXT,
      rain_free_hours TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // Older databases were created before last_irrigated existed. SQLite has no
  // "ADD COLUMN IF NOT EXISTS", so check the table first.
  const columns = db
    .prepare(`PRAGMA table_info(farmer_profiles)`)
    .all() as unknown as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "last_irrigated")) {
    db.exec(`ALTER TABLE farmer_profiles ADD COLUMN last_irrigated TEXT`);
  }
  if (!columns.some((column) => column.name === "last_sprayed")) {
    db.exec(`ALTER TABLE farmer_profiles ADD COLUMN last_sprayed TEXT`);
  }
  if (!columns.some((column) => column.name === "crop_quantity_quintal")) {
    db.exec(`ALTER TABLE farmer_profiles ADD COLUMN crop_quantity_quintal REAL NOT NULL DEFAULT 0`);
  }

  dbInstances.set(dbPath, db);
  return db;
}

/**
 * Delete every stored turn, the thread row, and the farmer profile for one thread.
 * Used by the `/reset` flow so a wiped farmer starts with no recalled history.
 */
export function deleteThreadHistory(threadId: string, dbPath = DEFAULT_DB_PATH): void {
  const db = getDb(dbPath);
  db.prepare(`DELETE FROM conversations WHERE thread_id = ?`).run(threadId);
  db.prepare(`DELETE FROM threads WHERE thread_id = ?`).run(threadId);
  db.prepare(`DELETE FROM farmer_profiles WHERE thread_id = ?`).run(threadId);
  db.prepare(`DELETE FROM fertilizer_details WHERE thread_id = ?`).run(threadId);
}

function resolveThreadId(scopeValue: unknown, fallbackKey: string): string {
  if (typeof scopeValue === "string" && scopeValue.length > 0) return scopeValue;
  if (Array.isArray(scopeValue) && scopeValue.length > 0) return scopeValue.join(":");
  return fallbackKey;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part) {
        return typeof part.text === "string" ? part.text : "";
      }
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

function isProfileField(value: unknown): value is ProfileField {
  return typeof value === "string" && (PROFILE_FIELDS as readonly string[]).includes(value);
}

function getProfileRow(threadId: string, dbPath = DEFAULT_DB_PATH): FarmerProfileRow | undefined {
  return getDb(dbPath)
    .prepare(
      `SELECT thread_id, name, location, crop, land_acres, crop_quantity_quintal,
              last_irrigated, last_sprayed, awaiting_field, asked_turn_id
       FROM farmer_profiles
       WHERE thread_id = ?`,
    )
    .get(threadId) as FarmerProfileRow | undefined;
}

function ensureProfileRow(
  threadId: string,
  dbPath = DEFAULT_DB_PATH,
  now = new Date().toISOString(),
): FarmerProfileRow {
  const existing = getProfileRow(threadId, dbPath);
  if (existing) return existing;

  getDb(dbPath)
    .prepare(
      `INSERT INTO farmer_profiles (thread_id, created_at, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(thread_id) DO NOTHING`,
    )
    .run(threadId, now, now);

  return getProfileRow(threadId, dbPath) ?? {
    thread_id: threadId,
    name: null,
    location: null,
    crop: null,
    land_acres: null,
    last_irrigated: null,
    awaiting_field: null,
    asked_turn_id: null,
  };
}

function saveProfileField(
  threadId: string,
  field: ProfileField,
  value: string,
  dbPath = DEFAULT_DB_PATH,
): void {
  const now = new Date().toISOString();
  getDb(dbPath)
    .prepare(`UPDATE farmer_profiles SET ${field} = ?, updated_at = ? WHERE thread_id = ?`)
    .run(value, now, threadId);
}

function setAwaitingField(
  threadId: string,
  field: ProfileField | null,
  askedTurnId: string | null,
  dbPath = DEFAULT_DB_PATH,
): void {
  const now = new Date().toISOString();
  getDb(dbPath)
    .prepare(
      `UPDATE farmer_profiles SET awaiting_field = ?, asked_turn_id = ?, updated_at = ?
       WHERE thread_id = ?`,
    )
    .run(field, askedTurnId, now, threadId);
}

/**
 * Record when the farmer last irrigated. Pass only a date the farmer actually
 * stated, preferably ISO `YYYY-MM-DD`. Passing null clears it back to
 * "not recorded". The value is shown to the model in the farmer profile block.
 */
export function setLastIrrigated(
  threadId: string,
  lastIrrigated: string | null,
  dbPath = DEFAULT_DB_PATH,
): void {
  const now = new Date().toISOString();
  ensureProfileRow(threadId, dbPath, now);
  getDb(dbPath)
    .prepare(`UPDATE farmer_profiles SET last_irrigated = ?, updated_at = ? WHERE thread_id = ?`)
    .run(lastIrrigated?.trim() || null, now, threadId);
}

function firstMissingField(row: FarmerProfileRow): ProfileField | null {
  for (const field of PROFILE_FIELDS) {
    const value = row[field];
    if (typeof value !== "string" || value.trim().length === 0) return field;
  }
  return null;
}

function nextMissingAfter(row: FarmerProfileRow, field: ProfileField): ProfileField | null {
  const start = PROFILE_FIELDS.indexOf(field) + 1;
  for (let i = start; i < PROFILE_FIELDS.length; i++) {
    const candidate = PROFILE_FIELDS[i]!;
    const value = row[candidate];
    if (typeof value !== "string" || value.trim().length === 0) return candidate;
  }
  return null;
}

function profileSummary(row: FarmerProfileRow): string {
  const lines: string[] = [];
  for (const field of PROFILE_FIELDS) {
    const value = row[field];
    if (typeof value === "string" && value.trim().length > 0) {
      lines.push(`- ${PROFILE_LABELS[field]}: ${value.trim()}`);
    }
  }

  const lastIrrigated =
    typeof row.last_irrigated === "string" ? row.last_irrigated.trim() : "";

  if (lines.length === 0 && lastIrrigated.length === 0) {
    return "Farmer profile: no details saved yet.";
  }

  // Always state this, so a missing date reads as "not recorded" instead of
  // letting the model assume the field was irrigated recently.
  lines.push(`- Last irrigated: ${lastIrrigated.length > 0 ? lastIrrigated : "not recorded"}`);

  return `Farmer profile (already saved for this farmer):\n${lines.join("\n")}`;
}

function loadRecentTurns(
  threadId: string,
  limit = RECENT_TURNS,
  dbPath = DEFAULT_DB_PATH,
  nowMs = Date.now(),
): ConversationRow[] {
  const since = new Date(
    nowMs - RECENT_HISTORY_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  const rows = getDb(dbPath)
    .prepare(
      `SELECT user_message, assistant_message, created_at
       FROM conversations
       WHERE thread_id = ? AND created_at >= ?
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(threadId, since, limit) as unknown as ConversationRow[];

  return rows.reverse(); // oldest first, so the block reads like a transcript
}

function trimForPrompt(text: string, maxChars: number): string {
  const value = text.replace(/\s+/g, " ").trim();
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Render the recent turns as a labeled transcript, oldest first. Returns null
 * when there is nothing recent enough to replay, so the prompt stays as small
 * as possible.
 *
 * Turns are added from newest to oldest and stopped at the character budget, so
 * a run of long messages keeps the latest context and drops the oldest turns
 * instead of overflowing the model's context window.
 */
function buildRecentConversation(rows: ConversationRow[]): string | null {
  const turns: string[][] = [];
  let used = RECENT_HISTORY_HEADER.join("\n").length + 1;

  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row === undefined) continue;

    const user = trimForPrompt(row.user_message, MAX_HISTORY_USER_CHARS);
    const assistant = trimForPrompt(row.assistant_message, MAX_HISTORY_ASSISTANT_CHARS);
    if (!user && !assistant) continue;

    const lines: string[] = [];
    if (user) lines.push(`Farmer: ${user}`);
    if (assistant) lines.push(`Kisan Saathi: ${assistant}`);

    const cost = lines.join("\n").length + 1;
    // Always keep the newest turn; for older turns, stop before the block
    // would cross the cap.
    if (turns.length > 0 && used + cost > MAX_RECENT_HISTORY_CHARS) break;

    turns.push(lines);
    used += cost;
  }

  if (turns.length === 0) return null;
  turns.reverse(); // oldest first, so the block reads like a transcript

  return [...RECENT_HISTORY_HEADER, ...turns.flat()].join("\n");
}

function buildOnboardingGuidance(row: FarmerProfileRow, currentTurnId: string): string {
  const missing = firstMissingField(row);
  if (missing === null) {
    return "Onboarding is complete and the farmer's profile is saved. Never ask for these details again; answer the farmer's questions normally.";
  }

  const awaiting = isProfileField(row.awaiting_field) ? row.awaiting_field : null;
  const isAskTurn = awaiting === null || row.asked_turn_id === currentTurnId;

  if (isAskTurn) {
    return `ONBOARDING: This farmer's profile is not complete. Ask the farmer exactly one question, nothing else, in simple Hindi: "${PROFILE_QUESTIONS[missing]}". Do not give any farming advice yet.`;
  }

  const next = nextMissingAfter(row, awaiting);
  if (next !== null) {
    return `ONBOARDING: The farmer is answering about their ${PROFILE_LABELS[awaiting]}. Acknowledge in one short Hindi line, then ask exactly one next question, nothing else: "${PROFILE_QUESTIONS[next]}". Do not give any farming advice yet.`;
  }

  return `ONBOARDING: The farmer is answering about their ${PROFILE_LABELS[awaiting]}. Confirm in one short Hindi line that their details are saved, then ask how you can help with their farm today.`;
}

/**
 * Build the system-prompt context block for a thread:
 * 1. Farmer's saved personal details + onboarding state (`farmer_profiles`)
 * 2. Recent conversation turns (`conversations`)
 */
export function buildSystemContextForThread(
  threadId: string,
  _currentTurnId: string,
  extraProfile?: {
    name?: string | null;
    location?: string | null;
    crops?: string | null;
    land_area?: string | null;
    mandi_preference?: string | null;
    notes?: string | null;
  } | null,
  dbPath = DEFAULT_DB_PATH,
): string {
  const db = getDb(dbPath);
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO threads (thread_id, created_at, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(thread_id) DO NOTHING`,
  ).run(threadId, now, now);

  const row = getProfileRow(threadId, dbPath);
  const fertilizer = getDb(dbPath)
    .prepare(`SELECT thread_id, phi_days, rain_free_hours FROM fertilizer_details WHERE thread_id = ?`)
    .get(threadId) as FertilizerDetailsRow | undefined;

  const name = extraProfile?.name?.trim() || row?.name?.trim() || null;
  const location = extraProfile?.location?.trim() || row?.location?.trim() || null;
  const crop = extraProfile?.crops?.trim() || row?.crop?.trim() || null;
  const landAcres = extraProfile?.land_area?.trim() || row?.land_acres?.trim() || null;
  const cropQuantityQuintal =
    typeof row?.crop_quantity_quintal === "number" && Number.isFinite(row.crop_quantity_quintal)
      ? row.crop_quantity_quintal
      : 0;
  const lastIrrigated = row?.last_irrigated?.trim() || null;
  const lastSprayed = row?.last_sprayed?.trim() || null;
  const phiDays = fertilizer?.phi_days?.trim() || null;
  const rainFreeHours = fertilizer?.rain_free_hours?.trim() || null;
  const mandi = extraProfile?.mandi_preference?.trim() || null;
  const notes = extraProfile?.notes?.trim() || null;

  const profileBlock = [
    `## farmer_profiles (thread_id: ${threadId})`,
    `- name: ${name ?? "null"}`,
    `- location: ${location ?? "null"}`,
    `- crop: ${crop ?? "null"}`,
    `- land_acres: ${landAcres ?? "null"}`,
    `- crop_quantity_quintal: ${cropQuantityQuintal}`,
    `- last_irrigated: ${lastIrrigated ?? "null"}`,
    `- last_sprayed: ${lastSprayed ?? "null"}`,
    ...(mandi ? [`- mandi_preference: ${mandi}`] : []),
    ...(notes ? [`- notes: ${notes}`] : []),
  ].join("\n");

  const fertilizerBlock = [
    `## fertilizer_details (thread_id: ${threadId})`,
    `- phi_days: ${phiDays ?? "null"}`,
    `- rain_free_hours: ${rainFreeHours ?? "null"}`,
  ].join("\n");

  const recentText = buildRecentConversation(loadRecentTurns(threadId, RECENT_TURNS, dbPath));

  const sections = [profileBlock, fertilizerBlock];
  if (recentText) {
    sections.push(`## Recent Conversation History\n${recentText}`);
  }
  sections.push(
    "IMPORTANT: Answer ONLY what the farmer's latest message (actual prompt) asks. The profile, fertilizer details, and recent conversation history above are context only — do not answer old questions or volunteer unrelated advice. Respond in the farmer's current language.",
  );

  return sections.join("\n\n");
}

function isOnboardingField(value: unknown): value is OnboardingField {
  return typeof value === "string" && (ONBOARDING_FIELDS as readonly string[]).includes(value);
}

function getFertilizerRow(threadId: string, dbPath = DEFAULT_DB_PATH): FertilizerDetailsRow | undefined {
  return getDb(dbPath)
    .prepare(`SELECT thread_id, phi_days, rain_free_hours FROM fertilizer_details WHERE thread_id = ?`)
    .get(threadId) as FertilizerDetailsRow | undefined;
}

function saveFertilizerField(
  threadId: string,
  field: "phi_days" | "rain_free_hours",
  value: string,
  dbPath = DEFAULT_DB_PATH,
): void {
  const now = new Date().toISOString();
  const db = getDb(dbPath);
  db.prepare(
    `INSERT INTO fertilizer_details (thread_id, created_at, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(thread_id) DO NOTHING`,
  ).run(threadId, now, now);
  db.prepare(`UPDATE fertilizer_details SET ${field} = ?, updated_at = ? WHERE thread_id = ?`).run(
    value,
    now,
    threadId,
  );
}

function firstMissingOnboardingField(
  profile: FarmerProfileRow,
  fertilizer: FertilizerDetailsRow | undefined,
): OnboardingField | null {
  for (const field of ONBOARDING_FIELDS) {
    const val =
      field === "phi_days" || field === "rain_free_hours"
        ? fertilizer?.[field]
        : profile[field];
    if (typeof val !== "string" || val.trim().length === 0) return field;
  }
  return null;
}

function parseLastIrrigatedToIsoDate(raw: string, now = new Date()): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

  const lower = trimmed.toLowerCase();
  let daysAgo: number | null = null;

  if (/^(today|aaj|आज)\b/.test(lower)) {
    daysAgo = 0;
  } else if (/^(yesterday|kal|कल)\b/.test(lower)) {
    daysAgo = 1;
  } else {
    const match = /(\d{1,3})/.exec(trimmed);
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 365) {
        daysAgo = parsed;
      }
    }
  }

  if (daysAgo === null) return trimmed;

  const kolkataToday = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const [y, m, d] = kolkataToday.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1, d - daysAgo));
  return target.toISOString().slice(0, 10);
}

/**
 * Deterministic 1-by-1 onboarding step (no LLM creativity).
 * Returns `{ handled: true, reply }` while collecting profile & fertilizer fields,
 * or `{ handled: false }` once onboarding is already complete.
 */
export function handleOnboardingStep(
  threadId: string,
  userMessage: string,
  dbPath = DEFAULT_DB_PATH,
): { handled: true; reply: string } | { handled: false } {
  const db = getDb(dbPath);
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO threads (thread_id, created_at, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET updated_at = excluded.updated_at`,
  ).run(threadId, now, now);

  let row = ensureProfileRow(threadId, dbPath, now);
  let fertilizer = getFertilizerRow(threadId, dbPath);
  const awaiting = isOnboardingField(row.awaiting_field) ? row.awaiting_field : null;

  if (awaiting !== null) {
    const cleaned = userMessage.trim().slice(0, MAX_PROFILE_VALUE_CHARS);
    if (cleaned.length > 0) {
      if (awaiting === "phi_days" || awaiting === "rain_free_hours") {
        saveFertilizerField(threadId, awaiting, cleaned, dbPath);
        fertilizer = getFertilizerRow(threadId, dbPath);
      } else {
        const valueToSave =
          awaiting === "last_irrigated" || awaiting === "last_sprayed"
            ? parseLastIrrigatedToIsoDate(cleaned)
            : cleaned;
        getDb(dbPath)
          .prepare(`UPDATE farmer_profiles SET ${awaiting} = ?, updated_at = ? WHERE thread_id = ?`)
          .run(valueToSave, now, threadId);
        row = getProfileRow(threadId, dbPath) ?? row;
      }
    }
  }

  const nextMissing = firstMissingOnboardingField(row, fertilizer);
  if (nextMissing !== null) {
    getDb(dbPath)
      .prepare(`UPDATE farmer_profiles SET awaiting_field = ?, asked_turn_id = NULL, updated_at = ? WHERE thread_id = ?`)
      .run(nextMissing, now, threadId);
    return { handled: true, reply: ONBOARDING_QUESTIONS[nextMissing] };
  }

  if (awaiting !== null) {
    setAwaitingField(threadId, null, null, dbPath);
    return {
      handled: true,
      reply: "धन्यवाद! आपकी जानकारी सेव हो गई है। अब बताइए, आज खेती में क्या मदद चाहिए?",
    };
  }

  return { handled: false };
}

/**
 * SQLite-backed per-thread farmer profile and onboarding state.
 * Stores each user's thread_id, linked turns, and onboarding profile in
 * `.eve/memory.db`. System instructions (`agent/instructions/context.ts`)
 * inject the saved profile and recent turns into the system prompt.
 */
export function sqliteHistoryMemory(
  dbPath = DEFAULT_DB_PATH,
  options: { recallInMemorySlot?: boolean } = {},
) {
  const recallInMemorySlot = options.recallInMemorySlot ?? true;

  return defineMemoryProvider({
    recall: {
      async "turn.started"(ctx) {
        ctx.abortSignal.throwIfAborted();
        if (!recallInMemorySlot) {
          // Profile details and recent conversation history are injected as
          // system-role instructions via `agent/instructions/context.ts`.
          return null;
        }

        const db = getDb(dbPath);
        const threadId = resolveThreadId(ctx.memory.scope.value, ctx.memory.scope.key);
        const now = new Date().toISOString();

        db.prepare(
          `INSERT INTO threads (thread_id, created_at, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(thread_id) DO NOTHING`,
        ).run(threadId, now, now);

        let row = ensureProfileRow(threadId, dbPath, now);
        const missing = firstMissingField(row);

        if (missing !== null && row.awaiting_field === null) {
          setAwaitingField(threadId, missing, ctx.turn.id, dbPath);
          row = getProfileRow(threadId, dbPath) ?? row;
        }

        const profileText = profileSummary(row);
        const guidanceText = buildOnboardingGuidance(row, ctx.turn.id);
        const recentText =
          missing === null
            ? buildRecentConversation(loadRecentTurns(threadId, RECENT_TURNS, dbPath))
            : null;

        const messages = [
          {
            id: "farmer-profile",
            content: `${profileText}\n\n${guidanceText}`,
          },
        ];
        if (recentText !== null) {
          messages.push({ id: "recent-conversation", content: recentText });
        }

        return { messages };
      },
    },

    capture: {
      async "turn.completed"(ctx) {
        ctx.abortSignal.throwIfAborted();
        const userText = ctx.turn.input
          .filter((m) => m.role === "user")
          .map((m) => extractMessageText(m.content))
          .filter(Boolean)
          .join("\n")
          .trim();

        let lastUserIdx = -1;
        for (let i = ctx.messages.length - 1; i >= 0; i--) {
          if (ctx.messages[i]?.role === "user") {
            lastUserIdx = i;
            break;
          }
        }

        const assistantText = ctx.messages
          .slice(lastUserIdx + 1)
          .filter((m) => m.role === "assistant")
          .map((m) => extractMessageText(m.content))
          .filter(Boolean)
          .join("\n")
          .trim();

        const db = getDb(dbPath);
        const threadId = resolveThreadId(ctx.memory.scope.value, ctx.memory.scope.key);
        const now = new Date().toISOString();

        if (userText || assistantText) {
          db.prepare(
            `INSERT INTO threads (thread_id, created_at, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(thread_id) DO UPDATE SET updated_at = excluded.updated_at`,
          ).run(threadId, now, now);

          db.prepare(
            `INSERT OR IGNORE INTO conversations
               (thread_id, session_id, operation_id, user_message, assistant_message, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          ).run(
            threadId,
            ctx.session.id,
            ctx.operationId,
            userText.slice(0, 600),
            assistantText.slice(0, 800),
            now,
          );
        }

        // Only advance the legacy awaiting_field state machine when recallInMemorySlot is enabled
        // (used by unit tests); live turns use `user_profile__save` instead of blindly capturing raw text.
        if (!recallInMemorySlot) return;

        const profile = getProfileRow(threadId, dbPath);
        if (!profile) return;

        const awaiting = isProfileField(profile.awaiting_field) ? profile.awaiting_field : null;
        if (awaiting === null) return;

        // The turn that asked the question is not an answer, so skip it.
        if (profile.asked_turn_id === ctx.turn.id) return;
        if (!userText) return;

        saveProfileField(
          threadId,
          awaiting,
          userText.slice(0, MAX_PROFILE_VALUE_CHARS),
          dbPath,
        );

        const updated = getProfileRow(threadId, dbPath);
        if (!updated) return;

        const next = firstMissingField(updated);
        setAwaitingField(threadId, next, null, dbPath);
      },
    },
  });
}
