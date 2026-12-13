import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Boom } from "@hapi/boom";
import {
  areJidsSameUser,
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  jidNormalizedUser,
  makeWASocket,
  normalizeMessageContent,
  useMultiFileAuthState,
  type proto,
  type WAMessage,
  type WAMessageKey,
} from "@whiskeysockets/baileys";
import { Client } from "eve/client";
import type { DeliveryResult } from "eve/sessions";
import qrcode from "qrcode-terminal";
import { resolveThread, rotateThread } from "./whatsapp-threads.ts";

const DEFAULT_EVE_URL = "http://127.0.0.1:2000";
const DEV_STATE_FILE = ".eve/dev-server-state.v1.json";
const EVE_TOKEN = process.env.EVE_TOKEN;
const AUTH_DIR = ".whatsapp-auth";
const STREAM_EDIT_INTERVAL_MS = 1000;

// Optional comma-separated phone numbers (digits only, e.g. "919876543210,14155551234").
// When unset, the bot responds in your "Message Yourself" chat and any 1-on-1 DM.
const ALLOWED_NUMBERS = new Set(
  (process.env.ALLOWED_NUMBERS ?? "")
    .split(",")
    .map((n) => n.replace(/\D/g, ""))
    .filter(Boolean),
);

function resolveEveUrl(): string {
  if (process.env.EVE_URL) return process.env.EVE_URL;
  try {
    if (existsSync(DEV_STATE_FILE)) {
      const state = JSON.parse(readFileSync(DEV_STATE_FILE, "utf8")) as { url?: unknown };
      if (typeof state.url === "string" && state.url.length > 0) {
        return state.url;
      }
    }
  } catch {
    // Ignore malformed state file and fall back to default URL.
  }
  return DEFAULT_EVE_URL;
}

function createEveClient(baseUrl: string): Client {
  return new Client({
    baseUrl,
    ...(EVE_TOKEN ? { auth: { bearer: EVE_TOKEN } } : {}),
  });
}

let eveUrl = resolveEveUrl();
let eve = createEveClient(eveUrl);

function refreshEveUrlIfNeeded(): boolean {
  const latestUrl = resolveEveUrl();
  if (latestUrl === eveUrl) return false;
  eveUrl = latestUrl;
  eve = createEveClient(eveUrl);
  console.log(`Detected updated eve server at ${eveUrl}`);
  return true;
}

type EveInteraction = DeliveryResult["interactions"][number];

const pendingInteractions = new Map<string, readonly EveInteraction[]>();
const chatQueues = new Map<string, Promise<void>>();
const sentMessageIds = new Set<string>();

const silentLogger = {
  level: "silent",
  child() {
    return this;
  },
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const execFileAsync = promisify(execFile);

const PYTHON_BIN = process.env.PYTHON_BIN ?? (process.platform === "win32" ? "python" : "python3");
const VOICE_TIMEOUT_MS = 60_000; // edge-tts + ffmpeg

type VoiceLang = "hi" | "mr" | "en";

function asVoiceLang(code: unknown): VoiceLang {
  return code === "mr" || code === "en" ? code : "hi";
}

const GROQ_API_KEY = process.env.GROQ_API_KEY;
// whisper-large-v3 is the most accurate for Marathi/Hindi; whisper-large-v3-turbo is cheaper/faster.
const GROQ_STT_MODEL = process.env.GROQ_STT_MODEL ?? "whisper-large-v3";
// Optional: force "mr" or "hi" instead of auto-detecting.
const WHISPER_LANGUAGE = process.env.WHISPER_LANGUAGE;

const LANGUAGE_CODES: Record<string, VoiceLang> = {
  marathi: "mr", mr: "mr", hindi: "hi", hi: "hi", english: "en", en: "en",
};

async function transcribeVoiceNote(
  sock: ReturnType<typeof makeWASocket>,
  msg: WAMessage,
): Promise<{ text: string; lang: VoiceLang }> {
  if (!GROQ_API_KEY) throw new Error("GROQ_API_KEY is not set");

  const buffer = (await downloadMediaMessage(
    msg,
    "buffer",
    {},
    // Lets Baileys re-request media WhatsApp has already expired from its CDN.
    { reuploadRequest: sock.updateMediaMessage, logger: silentLogger as never },
  )) as Buffer;

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buffer)], { type: "audio/ogg" }), "voice-note.ogg");
  form.append("model", GROQ_STT_MODEL);
  form.append("response_format", "verbose_json"); // includes the detected language
  form.append("temperature", "0");
  if (WHISPER_LANGUAGE) form.append("language", WHISPER_LANGUAGE);

  const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { authorization: `Bearer ${GROQ_API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    throw new Error(`Groq STT HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const data = (await res.json()) as { text?: string; language?: string };
  const detected = (WHISPER_LANGUAGE ?? data.language ?? "").toLowerCase();
  return { text: (data.text ?? "").trim(), lang: LANGUAGE_CODES[detected] ?? "hi" };
}

async function textToOggOpus(text: string, lang: VoiceLang): Promise<Buffer> {
  const spokenText = text
    .replace(/[*_`#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const tmpOut = path.join(os.tmpdir(), `wa-out-${randomUUID()}.ogg`);
  try {
    await execFileAsync(PYTHON_BIN, ["scripts/voice.py", "tts", spokenText, tmpOut, lang], {
      timeout: VOICE_TIMEOUT_MS,
    });
    return readFileSync(tmpOut);
  } finally {
    try { unlinkSync(tmpOut); } catch {}
  }
}

function extractText(message: proto.IMessage | null | undefined): string {
  if (!message) return "";
  const inner =
    message.ephemeralMessage?.message ??
    message.viewOnceMessage?.message ??
    message.viewOnceMessageV2?.message ??
    message;

  return (
    inner.conversation ??
    inner.extendedTextMessage?.text ??
    inner.imageMessage?.caption ??
    inner.videoMessage?.caption ??
    inner.documentMessage?.caption ??
    ""
  ).trim();
}

function isAllowedSender(chatId: string, altJid: string | undefined, isSelfChat: boolean): boolean {
  if (isSelfChat || ALLOWED_NUMBERS.size === 0) return true;
  const candidates = [chatId, altJid].filter((j): j is string => Boolean(j));
  return candidates.some((jid) => ALLOWED_NUMBERS.has(jid.split("@")[0].replace(/\D/g, "")));
}

function formatInteractions(interactions: readonly EveInteraction[]): string {
  return interactions
    .map((item) => {
      if (item.request.kind === "sign-in" && item.request.signIn) {
        const { instructions, userCode, url } = item.request.signIn;
        return [instructions ?? item.request.prompt, userCode && `Code: ${userCode}`, url]
          .filter(Boolean)
          .join("\n");
      }
      const options = (item.request.options ?? [])
        .map((opt, idx) => `${idx + 1}. ${opt.label}`)
        .join("\n");
      return options ? `${item.request.prompt}\n${options}` : item.request.prompt;
    })
    .join("\n\n");
}

function matchInteractionAnswers(text: string, interactions: readonly EveInteraction[]) {
  const trimmed = text.trim();
  const index = Number.parseInt(trimmed, 10);

  return interactions.map((item) => {
    const options = item.request.options ?? [];
    if (options.length > 0) {
      const byIndex = Number.isInteger(index) && index >= 1 && index <= options.length
        ? options[index - 1]
        : undefined;
      const byLabel = options.find(
        (opt) =>
          opt.label.toLowerCase() === trimmed.toLowerCase() ||
          opt.id.toLowerCase() === trimmed.toLowerCase(),
      );
      const chosen = byIndex ?? byLabel;
      if (chosen) {
        return { interactionId: item.interactionId, optionId: chosen.id };
      }
    }
    return { interactionId: item.interactionId, text: trimmed };
  });
}

async function fetchThread(path: string, body: unknown): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (EVE_TOKEN) headers.authorization = `Bearer ${EVE_TOKEN}`;

  const doFetch = () =>
    fetch(`${eveUrl}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

  try {
    return await doFetch();
  } catch (error) {
    if (error instanceof TypeError && refreshEveUrlIfNeeded()) {
      return await doFetch();
    }
    throw error;
  }
}

async function clearThreadHistory(threadId: string): Promise<void> {
  // Rebuild each turn from scratch: drop eve's model history, then let memory
  // recall re-inject the saved profile plus a short recent-conversation block.
  // Safe to ignore failures: a missing session simply has no history to clear.
  try {
    const response = await fetchThread(
      `/eve/v1/threads/${encodeURIComponent(threadId)}/clear`,
      {},
    );
    await response.text();
  } catch {
    // Ignore; the turn still runs with the recalled farmer profile.
  }
}

async function* readNdjson(response: Response): AsyncGenerator<Record<string, unknown>> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) yield JSON.parse(line) as Record<string, unknown>;
      newlineIndex = buffer.indexOf("\n");
    }
  }

  const tail = buffer.trim();
  if (tail) yield JSON.parse(tail) as Record<string, unknown>;
}

function queueForChat(chatKey: string, task: () => Promise<void>) {
  const prev = chatQueues.get(chatKey) ?? Promise.resolve();
  const next = prev.then(task, task).finally(() => {
    if (chatQueues.get(chatKey) === next) {
      chatQueues.delete(chatKey);
    }
  });
  chatQueues.set(chatKey, next);
}

async function handleMessage(
  sock: ReturnType<typeof makeWASocket>,
  msg: WAMessage,
): Promise<void> {
  if (!msg.message || !msg.key.remoteJid) return;
  if (msg.key.id && sentMessageIds.has(msg.key.id)) {
    sentMessageIds.delete(msg.key.id);
    return;
  }

  const chatId = msg.key.remoteJid;
  if (
    isJidGroup(chatId) ||
    isJidBroadcast(chatId) ||
    isJidStatusBroadcast(chatId) ||
    isJidNewsletter(chatId)
  ) {
    return;
  }

  const isSelfChat =
    areJidsSameUser(chatId, sock.user?.id) || areJidsSameUser(chatId, sock.user?.lid);

  // Never interrupt conversations you are having with other people.
  if (msg.key.fromMe && !isSelfChat) return;
  if (!isAllowedSender(chatId, msg.key.remoteJidAlt, isSelfChat)) return;

  // normalizeMessageContent unwraps ephemeral / view-once wrappers, so voice notes
  // sent in chats with disappearing messages on are still recognised.
  const isVoiceNote = Boolean(normalizeMessageContent(msg.message)?.audioMessage);
  let voiceLang: VoiceLang = "hi";
  let text = extractText(msg.message);
  if (!text && isVoiceNote) {
    try {
      const heard = await transcribeVoiceNote(sock, msg);
      text = heard.text;
      voiceLang = heard.lang;
    } catch (err) {
      console.error("Voice note transcription failed:", err);
      await sock.sendMessage(chatId, { text: "आवाज़ समझने में समस्या आई, कृपया दोबारा भेजें।" });
      return;
    }
    if (!text) {
      await sock.sendMessage(chatId, {
        text: "आवाज़ साफ़ सुनाई नहीं दी, कृपया थोड़ा पास से बोलकर दोबारा भेजें।",
      });
      return;
    }
  }
  if (!text) return;

  // Each phone number gets a stable, unique thread ID from the registry.
  const phoneJid = jidNormalizedUser(msg.key.remoteJidAlt ?? chatId);
  const threadId = resolveThread(phoneJid);

  const rememberSentId = (id: string | null | undefined) => {
    if (!id) return;
    sentMessageIds.add(id);
    if (sentMessageIds.size > 500) {
      const first = sentMessageIds.values().next().value;
      if (first) sentMessageIds.delete(first);
    }
  };

  const sendReply = async (replyText: string, editKey?: WAMessageKey) => {
    const sent = await sock.sendMessage(
      chatId,
      editKey ? { text: replyText, edit: editKey } : { text: replyText },
    );
    rememberSentId(sent?.key?.id);
    return sent?.key;
  };

  if (isVoiceNote) {
    await sendReply(`🎙️ मैंने सुना: “${text}”`).catch(() => {});
  }

  const cmd = text.toLowerCase();

  if (cmd === "/reset") {
    pendingInteractions.delete(threadId);
    await fetchThread(`/eve/v1/threads/${encodeURIComponent(threadId)}/reset`, {}).catch(() => {});
    const { newThreadId } = rotateThread(phoneJid);
    console.log(`Reset ${phoneJid}: ${threadId} -> ${newThreadId}`);
    await sendReply(
      "✅ आपकी पुरानी बातचीत मिटा दी गई है।\nअब नई शुरुआत करें — अपना नाम, गाँव और फसल बताएं।",
    );
    return;
  }

  if (cmd === "/new") {
    pendingInteractions.delete(threadId);
    await fetchThread(`/eve/v1/threads/${encodeURIComponent(threadId)}/end`, {
      reason: "User requested /new from WhatsApp",
    }).catch(() => {});
    await sendReply("Started a fresh conversation. (Memory is kept.)");
    return;
  }

  try {
    await sock.sendPresenceUpdate("composing", chatId).catch(() => {});

    const pending = pendingInteractions.get(threadId);
    const answering = pending !== undefined && pending.length > 0;
    let payload: { message: string } | { answers: ReturnType<typeof matchInteractionAnswers> };
    if (answering && pending) {
      pendingInteractions.delete(threadId);
      payload = { answers: matchInteractionAnswers(text, pending) };
    } else {
      payload = { message: text };
    }

    // A plain message starts a fresh context: clear old model history first.
    // Answering a pending question keeps history so the paused turn resumes.
    if (!answering) {
      await clearThreadHistory(threadId);
    }

    const response = await fetchThread(
      `/eve/v1/threads/${encodeURIComponent(threadId)}/messages`,
      payload,
    );
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    }

    let streamedKey: WAMessageKey | undefined;
    const textParts = new Map<string, string>();
    const ignoredParts = new Set<string>();
    let lastSentPreview = "";
    let lastEditAt = 0;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let flushChain = Promise.resolve();
    let result: DeliveryResult | undefined;

    const buildPreview = () => Array.from(textParts.values()).join("\n\n").trim();

    const flushPreview = () => {
      flushChain = flushChain.then(async () => {
        const preview = buildPreview();
        if (!preview || preview === lastSentPreview) return;
        const display = `${preview} ▍`;
        try {
          if (!streamedKey) {
            streamedKey = await sendReply(display);
          } else {
            await sendReply(display, streamedKey);
          }
          lastSentPreview = preview;
          lastEditAt = Date.now();
        } catch {
          // Ignore transient edit failures; final reply will still be sent cleanly.
        }
      });
      return flushChain;
    };

    const scheduleFlush = () => {
      // Voice turns reply with audio only; a streamed text bubble would be left
      // half-written with a trailing cursor because the final edit is skipped.
      if (isVoiceNote) return;
      const elapsed = Date.now() - lastEditAt;
      if (!streamedKey || elapsed >= STREAM_EDIT_INTERVAL_MS) {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = undefined;
        }
        void flushPreview();
        return;
      }
      if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          void flushPreview();
        }, STREAM_EDIT_INTERVAL_MS - elapsed);
      }
    };

    for await (const event of readNdjson(response)) {
      if (event.type === "content.delta") {
        const data = event.data as { partId: string; delta: string };
        if (ignoredParts.has(data.partId)) continue;
        textParts.set(data.partId, (textParts.get(data.partId) ?? "") + data.delta);
        scheduleFlush();
      } else if (event.type === "content.completed") {
        const data = event.data as { partId: string; kind: string; value?: unknown };
        if (data.kind === "reasoning") {
          ignoredParts.add(data.partId);
          textParts.delete(data.partId);
        } else if (data.kind === "text" && typeof data.value === "string") {
          textParts.set(data.partId, data.value);
        }
      } else if (event.type === "thread.result") {
        result = event.data as DeliveryResult;
      }
    }

    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    await flushChain;

    let finalText: string;
    if (result?.status === "awaiting-input" && result.interactions.length > 0) {
      pendingInteractions.set(threadId, result.interactions);
      const promptText = formatInteractions(result.interactions);
      const prefix = result.reply ? `${result.reply}\n\n` : "";
      finalText = `${prefix}${promptText}`;
    } else if (result?.status === "failed") {
      finalText = `Agent error: ${result.error?.message ?? "Unknown error"}`;
    } else {
      finalText = result?.reply?.trim() || buildPreview() || "(No response)";
    }

    if (isVoiceNote) {
      try {
        const oggBuffer = await textToOggOpus(finalText, voiceLang);
        const sentVoice = await sock.sendMessage(chatId, {
          audio: oggBuffer,
          mimetype: "audio/ogg; codecs=opus",
          ptt: true,
        });
        rememberSentId(sentVoice?.key?.id);
        return;
      } catch (err) {
        console.error("TTS failed, falling back to text:", err);
      }
    }

    if (streamedKey) {
      await sendReply(finalText, streamedKey).catch(() => sendReply(finalText));
    } else {
      await sendReply(finalText);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Failed to process WhatsApp message:", message);
    await sendReply(`Could not reach agent: ${message}`).catch(() => {});
  } finally {
    await sock.sendPresenceUpdate("paused", chatId).catch(() => {});
  }
}

async function connectWhatsApp(): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestWaWebVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: silentLogger,
    browser: Browsers.macOS("Chrome"),
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log("\nScan this QR code in WhatsApp -> Linked Devices -> Link a Device:\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      currentSock = sock;
      const phone = sock.user?.id?.split(":")[0] ?? "your account";
      console.log(
        `\nWhatsApp connected (${phone})! Send a message to yourself ("Message Yourself") or DM this number.`,
      );
      console.log('Tip: send "/new" anytime to start a fresh thread session.\n');
    }

    if (connection === "close") {
      currentSock = null;
      const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        console.error(
          `WhatsApp logged out. Delete the "${AUTH_DIR}" folder and run this script again to re-scan the QR code.`,
        );
        process.exit(1);
      }
      console.log("WhatsApp connection closed, reconnecting in 2s...");
      setTimeout(() => {
        connectWhatsApp().catch((err) => console.error("Reconnect failed:", err));
      }, 2000);
    }
  });

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      const chatId = msg.key.remoteJid;
      if (!chatId) continue;
      queueForChat(jidNormalizedUser(msg.key.remoteJidAlt ?? chatId), () => handleMessage(sock, msg));
    }
  });
}

let currentSock: ReturnType<typeof makeWASocket> | null = null;
let routineBusy = false;

async function routineTick() {
  if (routineBusy || !currentSock) return;
  routineBusy = true;
  try {
    const headers: Record<string, string> = EVE_TOKEN ? { authorization: `Bearer ${EVE_TOKEN}` } : {};
    const hhmm = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date());

    if (existsSync("config/time.json")) {
      const times = JSON.parse(readFileSync("config/time.json", "utf8")) as {
        routine_message_draft?: string;
        routine_message_sent?: string;
        routine_checkup_draft?: string;
        routine_checkup_sent?: string;
      };
      if (times.routine_message_draft && hhmm >= times.routine_message_draft) {
        await fetch(`${eveUrl}/eve/v1/routine-messages/draft`, { method: "POST", headers });
      }
      if (times.routine_message_sent && hhmm >= times.routine_message_sent) {
        await fetch(`${eveUrl}/eve/v1/routine-messages/release`, { method: "POST", headers });
      }
      if (times.routine_checkup_draft && hhmm === times.routine_checkup_draft) {
        await fetch(`${eveUrl}/eve/v1/routine-checkup/draft`, { method: "POST", headers });
      }
      if (times.routine_checkup_sent && hhmm === times.routine_checkup_sent) {
        await fetch(`${eveUrl}/eve/v1/routine-checkup/draft`, { method: "POST", headers });
        await fetch(`${eveUrl}/eve/v1/routine-checkup/release`, { method: "POST", headers });
      }
    }

    const res = await fetch(`${eveUrl}/eve/v1/routine-messages/pending`, { headers });
    if (!res.ok) return;
    const { messages = [] } = (await res.json()) as {
      messages?: Array<{ id: number; phone_jid: string; draft_text: string }>;
    };
    for (const item of messages) {
      const claimRes = await fetch(`${eveUrl}/eve/v1/routine-messages/${item.id}/claim`, {
        method: "POST",
        headers,
      });
      const claimData = (await claimRes.json()) as { claimed?: boolean };
      if (!claimData.claimed) continue;

      try {
        const sent = await currentSock.sendMessage(item.phone_jid, { text: item.draft_text });
        if (sent?.key?.id) sentMessageIds.add(sent.key.id);
        await fetch(`${eveUrl}/eve/v1/routine-messages/${item.id}/sent`, {
          method: "POST",
          headers,
        });
      } catch (e) {
        console.error("[routine] send failed", item.id, e);
        await fetch(`${eveUrl}/eve/v1/routine-messages/${item.id}/failed`, {
          method: "POST",
          headers,
        });
      }
    }
  } catch (e) {
    console.error("[routine] tick failed", e);
  } finally {
    routineBusy = false;
  }
}

async function main() {
  try {
    await eve.health();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Could not reach eve agent at ${eveUrl} (${message}).`);
    console.error('Start the agent first in another terminal with: npm run dev (or "npx eve dev --no-ui")');
    process.exit(1);
  }

  console.log(`Connected to eve agent at ${eveUrl}. Starting WhatsApp...`);
  setInterval(routineTick, 15_000);
  await connectWhatsApp();
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
