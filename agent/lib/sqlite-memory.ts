import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defineMemoryProvider } from "eve/memory";

const DEFAULT_DB_PATH = path.join(process.cwd(), ".eve", "memory.db");

// Context budgeting. Keep MODEL_CONTEXT_WINDOW_TOKENS in sync with agent/agent.ts.
// The injected memory block (personal info + recent history + onboarding note)
// must leave room for the system prompt, the reply, and the current user input.
const MODEL_CONTEXT_WINDOW_TOKENS = 8192;
const SYSTEM_PROMPT_RESERVE_TOKENS = 5200; // agent/instructions.md + framework notes
const RESPONSE_RESERVE_TOKENS = 700;
const CURRENT_INPUT_RESERVE_TOKENS = 200;
const CHARS_PER_TOKEN = 2.5; // conservative estimate for mixed Hindi/English text
const MEMORY_TOKEN_BUDGET = Math.max(
  800,
  MODEL_CONTEXT_WINDOW_TOKENS -
    SYSTEM_PROMPT_RESERVE_TOKENS -
    RESPONSE_RESERVE_TOKENS -
    CURRENT_INPUT_RESERVE_TOKENS,
);
const MEMORY_CHAR_BUDGET = Math.floor(MEMORY_TOKEN_BUDGET * CHARS_PER_TOKEN);
const RECALLED_TURNS = 25; // candidates fetched; trimmed to fit MEMORY_CHAR_BUDGET
const MAX_PROFILE_VALUE_CHARS = 200;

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

interface FarmerProfileRow {
  thread_id: string;
  name: string | null;
  location: string | null;
  crop: string | null;
  land_acres: string | null;
  awaiting_field: string | null;
  asked_turn_id: string | null;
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
      awaiting_field TEXT,
      asked_turn_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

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
      `SELECT thread_id, name, location, crop, land_acres, awaiting_field, asked_turn_id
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
  if (lines.length === 0) return "Farmer profile: no details saved yet.";
  return `Farmer profile (already saved for this farmer):\n${lines.join("\n")}`;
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
 * SQLite-backed per-thread recent conversation memory plus a farmer profile.
 * Stores each user's thread_id, linked turns, and onboarding profile in
 * `.eve/memory.db`. Recalls the saved profile (when present) and only the
 * recent conversation history from other sessions.
 */
export function sqliteHistoryMemory(dbPath = DEFAULT_DB_PATH) {
  return defineMemoryProvider({
    recall: {
      async "turn.started"(ctx) {
        ctx.abortSignal.throwIfAborted();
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

        // On a new thread, ask the first question of the onboarding sequence.
        if (missing !== null && row.awaiting_field === null) {
          setAwaitingField(threadId, missing, ctx.turn.id, dbPath);
          row = getProfileRow(threadId, dbPath) ?? row;
        }

        const profileText = profileSummary(row);
        const guidanceText = buildOnboardingGuidance(row, ctx.turn.id);

        // Personal info is always first and is never trimmed.
        const messages: Array<{ id: string; content: string }> = [
          { id: "farmer-profile", content: profileText },
        ];

        // The remaining budget goes to recent history, newest turns first.
        const remainingChars =
          MEMORY_CHAR_BUDGET - profileText.length - guidanceText.length - 60;

        if (remainingChars > 200) {
          const rows = db
            .prepare(
              `SELECT user_message, assistant_message, created_at
               FROM conversations
               WHERE thread_id = ? AND session_id != ?
               ORDER BY id DESC
               LIMIT ?`,
            )
            .all(threadId, ctx.session.id, RECALLED_TURNS) as Array<{
            user_message: string;
            assistant_message: string;
            created_at: string;
          }>;

          const blocks: string[] = [];
          let used = 0;
          for (const historyRow of rows) {
            const block = `User: ${historyRow.user_message}\nAssistant: ${historyRow.assistant_message}`;
            const cost = block.length + 2;
            if (used + cost > remainingChars) break;
            blocks.unshift(block);
            used += cost;
          }

          if (blocks.length > 0) {
            messages.push({
              id: "recent-conversation",
              content: `Recent conversation history:\n${blocks.join("\n\n")}`,
            });
          }
        }

        // The onboarding instruction sits closest to the current input.
        messages.push({ id: "onboarding-step", content: guidanceText });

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
