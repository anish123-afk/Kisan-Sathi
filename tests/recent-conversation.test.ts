import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  MAX_RECENT_HISTORY_CHARS,
  setLastIrrigated,
  sqliteHistoryMemory,
} from "../agent/lib/sqlite-memory";

const THREAD = "919999999999@s.whatsapp.net::6";
const abortSignal = new AbortController().signal;
const DAY_MS = 24 * 60 * 60 * 1000;

let dir: string | undefined;
let opId = 0;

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
  dir = mkdtempSync(path.join(tmpdir(), "recent-conversation-test-"));
  return path.join(dir, "memory.db");
}

/** Create the schema and a profile that has finished onboarding. */
function completeProfile(dbPath: string): void {
  setLastIrrigated(THREAD, null, dbPath);
  const db = new DatabaseSync(dbPath);
  db.prepare(
    `UPDATE farmer_profiles
     SET name = ?, location = ?, crop = ?, land_acres = ?
     WHERE thread_id = ?`,
  ).run("Ramesh", "Pune", "Tomato", "2", THREAD);
  db.close();
}

function addTurns(
  dbPath: string,
  turns: Array<{ user: string; assistant: string }>,
  firstCreatedAtMs = Date.now() - 60 * 60 * 1000,
): void {
  const db = new DatabaseSync(dbPath);
  const insert = db.prepare(
    `INSERT INTO conversations
       (thread_id, session_id, operation_id, user_message, assistant_message, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );

  turns.forEach((turn, index) => {
    opId += 1;
    insert.run(
      THREAD,
      "session-test",
      `op-${opId}`,
      turn.user,
      turn.assistant,
      new Date(firstCreatedAtMs + index * 60_000).toISOString(),
    );
  });
  db.close();
}

async function recallMessages(
  dbPath: string,
): Promise<Array<{ id: string; content: string }>> {
  const provider = sqliteHistoryMemory(dbPath) as unknown as {
    recall: { "turn.started": Function };
  };

  const result = (await provider.recall["turn.started"]({
    abortSignal,
    memory: { scope: { value: THREAD, key: "k" } },
    turn: { id: "t1" },
  })) as { messages: Array<{ id: string; content: string }> };

  return result.messages;
}

async function recentBlock(dbPath: string): Promise<string> {
  const messages = await recallMessages(dbPath);
  return messages.find((message) => message.id === "recent-conversation")?.content ?? "";
}

function longText(prefix: string, maxChars: number): string {
  return `${prefix} ` + "x".repeat(Math.max(0, maxChars - prefix.length - 1));
}

describe("recent conversation memory", () => {
  it("replays the six most recent turns, oldest first", async () => {
    const dbPath = newDb();
    completeProfile(dbPath);

    addTurns(
      dbPath,
      Array.from({ length: 7 }, (_, index) => ({
        user: `u${index + 1}`,
        assistant: `a${index + 1}`,
      })),
    );

    const block = await recentBlock(dbPath);

    expect(block).not.toBe("");
    expect(block).not.toContain("Farmer: u1"); // seventh-oldest turn dropped
    for (let index = 2; index <= 7; index++) {
      expect(block).toContain(`Farmer: u${index}`);
      expect(block).toContain(`Kisan Saathi: a${index}`);
    }
    expect(block.match(/Farmer:/g)).toHaveLength(6);
    expect(block.indexOf("Farmer: u2")).toBeLessThan(block.indexOf("Farmer: u7"));
  });

  it("caps a run of long turns and drops the oldest first", async () => {
    const dbPath = newDb();
    completeProfile(dbPath);

    addTurns(
      dbPath,
      Array.from({ length: 6 }, (_, index) => ({
        user: longText(`u${index + 1}`, 250),
        assistant: longText(`a${index + 1}`, 350),
      })),
    );

    const block = await recentBlock(dbPath);

    expect(block).not.toBe("");
    expect(block.length).toBeLessThanOrEqual(MAX_RECENT_HISTORY_CHARS);
    expect(block).toContain("Farmer: u6");
    expect(block).not.toContain("Farmer: u1");
  });

  it("skips the recent block while onboarding is incomplete", async () => {
    const dbPath = newDb();
    setLastIrrigated(THREAD, null, dbPath); // creates the row but no profile fields
    addTurns(dbPath, [
      { user: "hello", assistant: "namaste" },
      { user: "tomato", assistant: "theek hai" },
    ]);

    const messages = await recallMessages(dbPath);

    expect(messages[0]?.id).toBe("farmer-profile");
    expect(messages[0]?.content).toContain("ONBOARDING");
    expect(messages.some((message) => message.id === "recent-conversation")).toBe(false);
  });

  it("ignores turns older than the seven-day window", async () => {
    const dbPath = newDb();
    completeProfile(dbPath);

    addTurns(
      dbPath,
      [{ user: "old question", assistant: "old answer" }],
      Date.now() - 8 * DAY_MS,
    );
    addTurns(dbPath, [{ user: "fresh question", assistant: "fresh answer" }]);

    const block = await recentBlock(dbPath);

    expect(block).toContain("Farmer: fresh question");
    expect(block).not.toContain("Farmer: old question");
  });
});
