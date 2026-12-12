import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defineMemoryProvider } from "eve/memory";
import { defineTool } from "eve/tools";
import { z } from "zod";

const DEFAULT_PROFILE_DB_PATH = path.join(process.cwd(), ".eve", "user-profiles.db");

const profileDbInstances = new Map<string, DatabaseSync>();

function getProfileDb(dbPath = DEFAULT_PROFILE_DB_PATH): DatabaseSync {
  const existing = profileDbInstances.get(dbPath);
  if (existing) return existing;

  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS user_profiles (
      thread_id TEXT PRIMARY KEY,
      name TEXT,
      location TEXT,
      crops TEXT,
      land_area TEXT,
      mandi_preference TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  profileDbInstances.set(dbPath, db);
  return db;
}

export type UserProfileRow = {
  thread_id: string;
  name: string | null;
  location: string | null;
  crops: string | null;
  land_area: string | null;
  mandi_preference: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
};

export function getUserProfile(threadId: string, dbPath = DEFAULT_PROFILE_DB_PATH): UserProfileRow | null {
  const db = getProfileDb(dbPath);
  const row = db
    .prepare("SELECT * FROM user_profiles WHERE thread_id = ?")
    .get(threadId) as UserProfileRow | undefined;
  return row ?? null;
}

export function deleteUserProfile(threadId: string, dbPath = DEFAULT_PROFILE_DB_PATH): boolean {
  const db = getProfileDb(dbPath);
  const result = db.prepare("DELETE FROM user_profiles WHERE thread_id = ?").run(threadId);
  return Number(result.changes) > 0;
}

function resolveThreadId(scopeValue: unknown, fallbackKey: string): string {
  if (typeof scopeValue === "string" && scopeValue.length > 0) return scopeValue;
  if (Array.isArray(scopeValue) && scopeValue.length > 0) return scopeValue.join(":");
  return fallbackKey;
}

function formatProfile(row: UserProfileRow): string {
  const lines = [
    row.name && `- Name: ${row.name}`,
    row.location && `- Village/Location: ${row.location}`,
    row.crops && `- Crops: ${row.crops}`,
    row.land_area && `- Land / Quantity: ${row.land_area}`,
    row.mandi_preference && `- Mandi Preference: ${row.mandi_preference}`,
    row.notes && `- Notes: ${row.notes}`,
  ].filter(Boolean);

  return lines.join("\n");
}

/**
 * Separate relational SQLite store for each user's structured personal & farm details,
 * keyed by `thread_id`.
 */
export function userProfileMemory(dbPath = DEFAULT_PROFILE_DB_PATH) {
  return defineMemoryProvider({
    recall: {
      async "turn.started"(ctx) {
        ctx.abortSignal.throwIfAborted();
        const threadId = resolveThreadId(ctx.memory.scope.value, ctx.memory.scope.key);
        const row = getUserProfile(threadId, dbPath);
        if (!row) return null;

        const formatted = formatProfile(row);
        if (!formatted) return null;

        return {
          messages: [
            {
              id: "user-profile",
              content: `Saved personal details for this user (thread "${threadId}"):\n${formatted}`,
            },
          ],
        };
      },
    },

    async tools(ctx) {
      const threadId = resolveThreadId(ctx.memory.scope.value, ctx.memory.scope.key);
      return {
        save: defineTool({
          description:
            "Save or update this user's personal and farm details in the database. Only pass fields the user actually shared or updated.",
          inputSchema: z.object({
            name: z.string().optional().describe("Farmer's name"),
            location: z.string().optional().describe("Village, taluka, district, or state"),
            crops: z.string().optional().describe("Crops being cultivated"),
            landArea: z.string().optional().describe("Land area or crop quantity"),
            mandiPreference: z.string().optional().describe("Preferred mandi or market"),
            notes: z.string().optional().describe("Other relevant personal or field details"),
          }),
          async execute(input) {
            const db = getProfileDb(dbPath);
            const existing = getUserProfile(threadId, dbPath);
            const now = new Date().toISOString();

            const next = {
              name: input.name?.trim() || existing?.name || null,
              location: input.location?.trim() || existing?.location || null,
              crops: input.crops?.trim() || existing?.crops || null,
              land_area: input.landArea?.trim() || existing?.land_area || null,
              mandi_preference: input.mandiPreference?.trim() || existing?.mandi_preference || null,
              notes: input.notes?.trim() || existing?.notes || null,
            };

            db.prepare(
              `INSERT INTO user_profiles
                 (thread_id, name, location, crops, land_area, mandi_preference, notes, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(thread_id) DO UPDATE SET
                 name = excluded.name,
                 location = excluded.location,
                 crops = excluded.crops,
                 land_area = excluded.land_area,
                 mandi_preference = excluded.mandi_preference,
                 notes = excluded.notes,
                 updated_at = excluded.updated_at`,
            ).run(
              threadId,
              next.name,
              next.location,
              next.crops,
              next.land_area,
              next.mandi_preference,
              next.notes,
              existing?.created_at ?? now,
              now,
            );

            return { saved: true, threadId, profile: next };
          },
        }),
      };
    },
  });
}
