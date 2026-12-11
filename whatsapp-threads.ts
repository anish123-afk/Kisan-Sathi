import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DB_PATH = path.join(process.cwd(), ".eve", "memory.db");

let db: DatabaseSync | undefined;

function getDb(dbPath = DEFAULT_DB_PATH): DatabaseSync {
  if (db) return db;

  mkdirSync(path.dirname(dbPath), { recursive: true });
  const instance = new DatabaseSync(dbPath);
  instance.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS active_threads (
      phone_jid TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);

  db = instance;
  return db;
}

function readThread(jid: string, dbPath = DEFAULT_DB_PATH): { thread_id: string; generation: number } | undefined {
  return getDb(dbPath)
    .prepare(`SELECT thread_id, generation FROM active_threads WHERE phone_jid = ?`)
    .get(jid) as { thread_id: string; generation: number } | undefined;
}

/**
 * Return this phone number's current thread ID.
 * On first sight a stable thread ID (the JID itself) is stored, so existing
 * conversations keep their memory after this registry is introduced.
 */
export function resolveThread(jid: string, dbPath = DEFAULT_DB_PATH): string {
  const existing = readThread(jid, dbPath);
  if (existing) return existing.thread_id;

  const now = new Date().toISOString();
  getDb(dbPath)
    .prepare(
      `INSERT INTO active_threads (phone_jid, thread_id, generation, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(phone_jid) DO NOTHING`,
    )
    .run(jid, jid, 0, now);

  return readThread(jid, dbPath)?.thread_id ?? jid;
}

/**
 * Issue a brand-new thread ID for this phone number.
 * The next message resolves to the new ID, which starts a fresh eve session
 * and an empty memory scope even if ending the old session failed.
 */
export function rotateThread(
  jid: string,
  dbPath = DEFAULT_DB_PATH,
): { oldThreadId: string; newThreadId: string } {
  const existing = readThread(jid, dbPath);
  const generation = (existing?.generation ?? 0) + 1;
  const newThreadId = `${jid}::${generation}`;
  const oldThreadId = existing?.thread_id ?? jid;
  const now = new Date().toISOString();

  getDb(dbPath)
    .prepare(
      `INSERT INTO active_threads (phone_jid, thread_id, generation, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(phone_jid) DO UPDATE SET
         thread_id = excluded.thread_id,
         generation = excluded.generation,
         updated_at = excluded.updated_at`,
    )
    .run(jid, newThreadId, generation, now);

  return { oldThreadId, newThreadId };
}
