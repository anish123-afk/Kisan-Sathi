import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { setLastIrrigated, sqliteHistoryMemory } from "../agent/lib/sqlite-memory";

const THREAD = "919999999999@s.whatsapp.net::9";
const abortSignal = new AbortController().signal;

let dir: string | undefined;

afterEach(() => {
  if (dir) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // The provider keeps pooled connections open for the process lifetime, so
      // Windows may refuse to delete the temp directory. Harmless.
    }
  }
  dir = undefined;
});

function newDb(): string {
  dir = mkdtempSync(path.join(tmpdir(), "last-irrigated-test-"));
  return path.join(dir, "memory.db");
}

/**
 * Build a database with the farmer_profiles schema from before the
 * last_irrigated column existed, so the migration path is exercised.
 */
function oldSchemaDb(): string {
  const dbPath = newDb();
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      operation_id TEXT NOT NULL UNIQUE,
      user_message TEXT NOT NULL,
      assistant_message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE farmer_profiles (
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
  db.prepare(
    `INSERT INTO farmer_profiles
       (thread_id, name, location, crop, land_acres, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(THREAD, "Ramesh", "Pune", "Tomato", "2", "2026-01-01", "2026-01-01");
  db.close();
  return dbPath;
}

function recallFor(dbPath: string, threadId = THREAD) {
  const provider = sqliteHistoryMemory(dbPath) as unknown as {
    recall: { "turn.started": Function };
  };
  return provider.recall["turn.started"];
}

async function profileTextFor(dbPath: string, threadId = THREAD): Promise<string> {
  const result = (await recallFor(dbPath)({
    abortSignal,
    memory: { scope: { value: threadId, key: "k" } },
    turn: { id: "t1" },
  })) as { messages: Array<{ id: string; content: string }> };
  return result.messages[0]!.content;
}

describe("last_irrigated", () => {
  it("adds the column to an existing database and reports it as not recorded", async () => {
    const dbPath = oldSchemaDb();

    const profile = await profileTextFor(dbPath);
    expect(profile).toContain("- Last irrigated: not recorded");

    const db = new DatabaseSync(dbPath);
    const columns = db.prepare(`PRAGMA table_info(farmer_profiles)`).all() as Array<{
      name: string;
    }>;
    db.close();
    expect(columns.map((column) => column.name)).toContain("last_irrigated");
  });

  it("shows the saved date in the farmer profile block", async () => {
    const dbPath = oldSchemaDb();
    setLastIrrigated(THREAD, "2026-12-10", dbPath);

    expect(await profileTextFor(dbPath)).toContain("- Last irrigated: 2026-12-10");
  });

  it("defaults to null for a brand new farmer profile", async () => {
    const dbPath = newDb();
    await profileTextFor(dbPath, "new@thread::1");

    const db = new DatabaseSync(dbPath);
    const row = db
      .prepare(`SELECT last_irrigated FROM farmer_profiles WHERE thread_id = ?`)
      .get("new@thread::1") as { last_irrigated: string | null };
    db.close();

    expect(row.last_irrigated).toBeNull();
  });
});
