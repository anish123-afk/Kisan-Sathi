import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DB_PATH = path.join(process.cwd(), ".eve", "memory.db");

function getQueueDb(dbPath = DEFAULT_DB_PATH): DatabaseSync {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS scheduled_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      draft_text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'drafted',
      created_at TEXT NOT NULL,
      sent_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_scheduled_messages_status
      ON scheduled_messages (status, kind, id);
  `);
  try { db.exec(`ALTER TABLE scheduled_messages ADD COLUMN draft_date TEXT`); } catch {}
  try { db.exec(`ALTER TABLE scheduled_messages ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE farmer_profiles ADD COLUMN awaiting_checkup INTEGER NOT NULL DEFAULT 0`); } catch {}
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_sched_once ON scheduled_messages (thread_id, kind, draft_date)`);
  return db;
}

export const CHECKUP_PROMPT_TEXT =
  "नमस्ते! आज आपने खेत में क्या किया? (जैसे: सिंचाई की, बारिश हुई, या खाद/दवाई का छिड़काव किया?)";

export const CHECKUP_THANKS_TEXT =
  "धन्यवाद! आपकी जानकारी अपडेट कर दी गई है। अगर आपको किसी भी प्रकार की मदद चाहिए तो बताएं।";

export function setAwaitingCheckup(threadId: string, awaiting: boolean, dbPath = DEFAULT_DB_PATH): void {
  const db = getQueueDb(dbPath);
  db.prepare(`UPDATE farmer_profiles SET awaiting_checkup = ? WHERE thread_id = ?`).run(
    awaiting ? 1 : 0,
    threadId,
  );
}

export function handleCheckupReply(
  threadId: string,
  userMessage: string,
  dbPath = DEFAULT_DB_PATH,
): { handled: true; reply: string } | { handled: false } {
  const db = getQueueDb(dbPath);
  const row = db
    .prepare(`SELECT awaiting_checkup FROM farmer_profiles WHERE thread_id = ?`)
    .get(threadId) as { awaiting_checkup?: number } | undefined;

  if (!row || row.awaiting_checkup !== 1) return { handled: false };

  const text = userMessage.toLowerCase();
  const today = istDate();
  const now = new Date().toISOString();

  const didIrrigateOrRain =
    /(rain|baarish|barish|irrigat|sinchan|paani|pani|बारिश|सिंचाई|पाणी)/i.test(text);
  const didSpray =
    /(spray|fertilizer|pesticide|chidkav|chidkaav|dawai|dawa|khad|favarni|phavarni|छिड़काव|खाद|दवाई|फवारणी)/i.test(
      text,
    );

  if (didIrrigateOrRain) {
    db.prepare(`UPDATE farmer_profiles SET last_irrigated = ?, updated_at = ? WHERE thread_id = ?`).run(
      today,
      now,
      threadId,
    );
  }
  if (didSpray) {
    db.prepare(`UPDATE farmer_profiles SET last_sprayed = ?, updated_at = ? WHERE thread_id = ?`).run(
      today,
      now,
      threadId,
    );
  }

  setAwaitingCheckup(threadId, false, dbPath);
  return { handled: true, reply: CHECKUP_THANKS_TEXT };
}

export function istDate(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
}

export function hasDraftToday(threadId: string, kind: string, dbPath = DEFAULT_DB_PATH): boolean {
  const db = getQueueDb(dbPath);
  return !!db.prepare(
    `SELECT 1 FROM scheduled_messages WHERE thread_id=? AND kind=? AND draft_date=?`,
  ).get(threadId, kind, istDate());
}

/** Convert 24-hour "HH:MM" into a 5-field cron expression ("MM HH * * *"). */
export function timeToCron(hhmm: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) throw new Error(`Invalid 24-hour time "${hhmm}" in config/time.json`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`Out-of-range 24-hour time "${hhmm}" in config/time.json`);
  }
  return `${minute} ${hour} * * *`;
}

export function listActiveThreads(dbPath = DEFAULT_DB_PATH): Array<{ phone_jid: string; thread_id: string }> {
  const db = getQueueDb(dbPath);
  return db
    .prepare(`SELECT phone_jid, thread_id FROM active_threads`)
    .all() as Array<{ phone_jid: string; thread_id: string }>;
}

export function getReadyMessages(dbPath = DEFAULT_DB_PATH): Array<{
  id: number;
  phone_jid: string;
  thread_id: string;
  draft_text: string;
}> {
  const db = getQueueDb(dbPath);
  return db
    .prepare(
      `SELECT m.id, COALESCE(a.phone_jid, m.thread_id) AS phone_jid, m.thread_id, m.draft_text
       FROM scheduled_messages m
       LEFT JOIN active_threads a ON a.thread_id = m.thread_id
       WHERE m.status = 'ready_to_send'
       ORDER BY m.id ASC`,
    )
    .all() as Array<{ id: number; phone_jid: string; thread_id: string; draft_text: string }>;
}

export function markMessageSent(id: number, dbPath = DEFAULT_DB_PATH): void {
  const db = getQueueDb(dbPath);
  db.prepare(`UPDATE scheduled_messages SET status = 'sent', sent_at = ? WHERE id = ?`).run(
    new Date().toISOString(),
    id,
  );
}

export function saveDraftedMessage(
  threadId: string,
  kind: "routine_message" | "routine_checkup",
  draftText: string,
  dbPath = DEFAULT_DB_PATH,
): void {
  const db = getQueueDb(dbPath);
  db.prepare(
    `INSERT OR IGNORE INTO scheduled_messages
       (thread_id, kind, draft_text, status, created_at, draft_date)
     VALUES (?, ?, ?, 'drafted', ?, ?)`,
  ).run(threadId, kind, draftText, new Date().toISOString(), istDate());
}

export function releaseDraftedMessages(
  kind: "routine_message" | "routine_checkup",
  dbPath = DEFAULT_DB_PATH,
): number {
  const db = getQueueDb(dbPath);
  const today = istDate();
  db.prepare(
    `UPDATE scheduled_messages SET status='expired'
     WHERE kind=? AND status IN ('drafted','ready_to_send') AND draft_date < ?`,
  ).run(kind, today);
  const res = db
    .prepare(
      `UPDATE scheduled_messages SET status='ready_to_send'
       WHERE kind=? AND status='drafted' AND draft_date=?`,
    )
    .run(kind, today);
  return Number(res.changes);
}

export function claimMessage(id: number, dbPath = DEFAULT_DB_PATH): boolean {
  const db = getQueueDb(dbPath);
  return (
    Number(
      db
        .prepare(
          `UPDATE scheduled_messages SET status='sending'
           WHERE id=? AND status='ready_to_send'`,
        )
        .run(id).changes,
    ) === 1
  );
}

export function markMessageFailed(id: number, dbPath = DEFAULT_DB_PATH): void {
  const db = getQueueDb(dbPath);
  db.prepare(
    `UPDATE scheduled_messages
     SET attempts = attempts + 1,
         status = CASE WHEN attempts + 1 >= 5 THEN 'failed' ELSE 'ready_to_send' END
     WHERE id=?`,
  ).run(id);
}
