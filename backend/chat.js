// Chat with the model that runs on this machine (Ollama).
//
// - Saved chats live in their own file (backend/data/chats.db), so a data import
//   that rebuilds alumni.db never touches them. Temporary chats are never stored.
// - The model can only hold CHAT_CONTEXT tokens at once. When a chat grows past
//   COMPRESS_AT, the older part is replaced, for the model only, by a summary the
//   model writes itself. The page still shows every message.
// - Questions about students are answered from the alumni database: ask.js turns the question
//   into a read-only search and words the answer from the result. The model is not asked for
//   those; it answers everything else, and can see earlier results. It never runs a query.
//
// Never log what was asked or answered, or chat titles: sizes and timings only.

import express from "express";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clean, createLogger } from "./logger.js";
import { answerFromDatabase, glance, preview } from "./ask.js";
import { meaningsOf, preloadMeanings, searchLikeness } from "./semantic.js";
import { adminReply, describeRequest, looksLikeChange } from "./admin.js";

const log = createLogger("chat");
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const OLLAMA_URL = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
export const CHAT_MODEL = process.env.CHAT_MODEL || "lfm3:1.7b-q4_K_M";
// Pictures are read by a second model: the chat model is text only.
export const VISION_MODEL = process.env.VISION_MODEL || "lfm3-vl";

// Sizes are in tokens (about 4 characters of English each).
export const CHAT_CONTEXT = Number(process.env.CHAT_CONTEXT) || 8192; // what the model holds at once
const COMPRESS_AT = Math.floor(CHAT_CONTEXT * 0.7); // compress the older part beyond this
// Newest messages that stay word for word after compressing. The model has to re-read them
// (plus the summary), so a larger share means a longer wait at that moment.
const KEEP_RECENT = Math.floor(CHAT_CONTEXT * 0.2);
const MAX_REPLY = 1024; // longest single answer
// A model that stops producing words is ended, so one stuck answer cannot hold up everything after it.
const FIRST_WORD_SECONDS = 150; // on top of the time it needs to read the conversation
const SILENCE_SECONDS = 75; // between one word and the next
const MAX_SUMMARY = 320;
const MAX_MESSAGE_CHARS = 8000;
const MAX_FILE_CHARS = 8000; // of an attached file's text; the rest is cut off (the model would take minutes to read more)
const MAX_FILES = 4;
const MAX_PICTURES = 2;
const MAX_PICTURE_CHARS = 8_000_000; // as base64, about 6 MB
const KEEP_PICTURE_CHARS = 900_000; // a picture up to this size (about 650 KB) is kept with a saved chat
const VISION_SYSTEM =
  "You are the assistant in a university alumni office's app. Look at the picture and answer the question about it. " +
  "If it contains text, read it out exactly. Say plainly when something cannot be made out, and never guess names or numbers. Reply briefly, in Markdown.";
// This machine reads a conversation it has not just seen at about this many tokens a second
// (measured), so reopening a long chat costs a noticeable wait. Continuing one is instant.
const READ_SPEED = Number(process.env.CHAT_READ_SPEED) || 55;

// Kept short on purpose: the model re-reads it at the start of every new chat.
const SYSTEM =
  "You are the assistant in a university alumni office's app. The app searches the alumni database by itself and answers those questions directly, " +
  "so earlier messages may contain [Result] blocks with what it found: you may use them. " +
  "You cannot search or change records yourself. Never invent names, numbers or contact details. If you are asked for data that is not already " +
  "in this conversation, say that it was not understood as a search and suggest wording such as \"alumni of the School of Law who graduated in 2025\". " +
  "Otherwise answer normally and briefly, in Markdown, using what was said earlier. Answer a greeting in one sentence.";

// An admin chat can also change records, but never through the model: admin.js reads those
// messages by fixed rules and writes only after two confirmations. The model must not pretend otherwise.
const ADMIN_SYSTEM =
  "You are the assistant in the admin mode of a university alumni office's app. The app itself reads requests to change student records, such as " +
  "\"change phone of 1RVU22CSE001 to 9876543210\", shows what would change, and writes it only after the person has confirmed twice. " +
  "You never change, add or delete anything yourself, and you must never say that a change was made or will be made. If you are asked to change data, " +
  "say that the wording was not understood as a change and that typing \"rules\" shows how to say it. " +
  "The app also searches the alumni database by itself, so earlier messages may contain [Result] blocks with what it found: you may use them. " +
  "Never invent names, numbers or contact details. Otherwise answer normally and briefly, in Markdown, using what was said earlier.";
// Said by the app in a normal or temporary chat when a message asks for a record to be changed.
const READ_ONLY_CHAT =
  "This chat only reads the data, so nothing was changed. Records are changed in **Admin mode**: use the Admin mode button at the top right, " +
  "or pick “Convert to admin chat” in this chat's menu (⋯) to carry this conversation over.";

const SUMMARY_ASK =
  "Pause the conversation. Write a summary of everything above for your own later use, because the earlier " +
  "messages will no longer be visible to you. Cover: what the person is working on and wants, the facts, names, " +
  "numbers and decisions that were stated, anything they asked you to remember, and what is still open. " +
  "If an earlier summary was given to you, carry its points over. Use short bullet points, at most 200 words. " +
  "Do not add anything that was not said, and do not address the person.";

// ---------------------------------------------------------------- storage

const dataDir = path.join(__dirname, "data");
mkdirSync(dataDir, { recursive: true });
export const CHATS_DB_PATH = process.env.CHATS_DB || path.join(dataDir, "chats.db");

const db = new DatabaseSync(CHATS_DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS chats (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    title          TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    archived_at    TEXT,                        -- set = hidden from the main list
    summary        TEXT,                        -- what the model keeps of the older part
    summary_upto   INTEGER NOT NULL DEFAULT 0,  -- last message id the summary replaces (0 = none)
    context_tokens INTEGER NOT NULL DEFAULT 0,  -- how much the model was holding after the last reply
    continued_from INTEGER                      -- the chat this one continues, if any
  );
  CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id    INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    role       TEXT NOT NULL,                   -- user | assistant
    content    TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'done',    -- done | stopped (cut short) | database (written by the app from a search)
    tokens     INTEGER,
    seconds    REAL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_by_chat ON messages(chat_id, id);
`);
// Added later: the database result found for a question, as JSON { page, context, remember }.
if (!db.prepare("PRAGMA table_info(messages)").all().some((c) => c.name === "lookup")) db.exec("ALTER TABLE messages ADD COLUMN lookup TEXT");
// What was attached to a question, as JSON [{ name, kind: "text" | "image", text, cut, data }]. A picture is kept
// (as `data`) so that it shows again when the chat is reopened and later questions can be about it.
if (!db.prepare("PRAGMA table_info(messages)").all().some((c) => c.name === "files")) db.exec("ALTER TABLE messages ADD COLUMN files TEXT");
// Admin mode. A chat is 'normal' or 'admin': the two are listed apart, and a chat can go from
// normal to admin but never back. An answer that prepared a change carries the number of that
// request (kept in alumni.db by admin.js, with what was changed).
if (!db.prepare("PRAGMA table_info(chats)").all().some((c) => c.name === "mode")) db.exec("ALTER TABLE chats ADD COLUMN mode TEXT NOT NULL DEFAULT 'normal'");
if (!db.prepare("PRAGMA table_info(messages)").all().some((c) => c.name === "request")) db.exec("ALTER TABLE messages ADD COLUMN request INTEGER");

const statements = new Map();
function prepare(sql) {
  let stmt = statements.get(sql);
  if (!stmt) statements.set(sql, (stmt = db.prepare(sql)));
  return stmt;
}
const all = (sql, ...params) => prepare(sql).all(...params);
const get = (sql, ...params) => prepare(sql).get(...params);
const run = (sql, ...params) => prepare(sql).run(...params);
const now = () => new Date().toISOString();

const getChat = (id) => (Number.isInteger(id) ? get("SELECT * FROM chats WHERE id = ?", id) : undefined);

function createChat(title, extra = {}) {
  const at = now();
  const { lastInsertRowid } = run(
    "INSERT INTO chats (title, created_at, updated_at, summary, continued_from, context_tokens, mode) VALUES (?, ?, ?, ?, ?, ?, ?)",
    title,
    at,
    at,
    extra.summary ?? null,
    extra.continuedFrom ?? null,
    extra.summary ? estimate(SYSTEM) + estimate(extra.summary) : 0,
    extra.mode === "admin" ? "admin" : "normal"
  );
  return getChat(Number(lastInsertRowid));
}

function addMessage(chatId, role, content, { status = "done", tokens = null, seconds = null, lookup = null, files = null, request = null } = {}) {
  const at = now();
  const { lastInsertRowid } = run(
    "INSERT INTO messages (chat_id, role, content, status, tokens, seconds, created_at, lookup, files, request) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    chatId,
    role,
    content,
    status,
    tokens,
    seconds,
    at,
    lookup ? JSON.stringify(lookup) : null,
    files?.length ? JSON.stringify(files) : null,
    request
  );
  run("UPDATE chats SET updated_at = ? WHERE id = ?", at, chatId);
  return Number(lastInsertRowid);
}

// The messages the model still reads word for word (everything after the summary).
// A question that was answered from the database is followed by what the database returned.
// So is one with a file attached: by the file's text, unless the database already answered from it.
function forModel(content, lookup, files) {
  const parts = [content];
  for (const f of files || []) {
    if (f.kind === "image") parts.push(`[Picture attached: ${f.name}]`);
    else if (lookup) parts.push(`[File attached: ${f.name}]`);
    else parts.push(`[File attached: ${f.name}${f.cut ? ", the beginning only" : ""}]\n${f.text}`);
  }
  if (lookup?.context) parts.push(lookup.context);
  return parts.join("\n\n");
}

// What arrived attached to a question, checked and cut to size.
function attachmentsOf(list) {
  const files = [];
  const pictures = [];
  for (const a of Array.isArray(list) ? list.slice(0, 8) : []) {
    const name = clean(a?.name, 80) || "file";
    if (a?.kind === "image" && typeof a.data === "string" && a.data.length <= MAX_PICTURE_CHARS && /^[A-Za-z0-9+/]+=*$/.test(a.data) && pictures.length < MAX_PICTURES) {
      pictures.push({ name, data: a.data });
    } else if (a?.kind === "text" && typeof a.text === "string" && a.text.trim() && files.length < MAX_FILES) {
      files.push({ name, kind: "text", text: a.text.slice(0, MAX_FILE_CHARS), cut: a.cut === true || a.text.length > MAX_FILE_CHARS });
    }
  }
  return { files, pictures };
}
// University seat numbers such as 1RVU22CSE001, wherever they appear in a file.
const USN = /\b\d[A-Z]{2,4}\d{2}[A-Z]{2,6}\d{2,4}\b/gi;
// A later question about a picture that was sent earlier: the picture, and what was already said
// about it. `turns` is the conversation up to now, newest last, each { role, content, pictures }.
// The picture just before the question is assumed to be what it is about; an older one only when
// the question says so.
const ABOUT_A_PICTURE = /\b(picture|image|photo|screenshot|scan|scanned|pic)\b/i;
const SMALL_TALK = /^\s*(thanks?|thank you|ok(ay)?|great|nice|cool|hi+|hello|hey|bye|good (morning|afternoon|evening|night))\b[\s.!]*$/i;
function earlierPicture(turns, question) {
  const asked = turns.map((t) => t.role).lastIndexOf("user");
  for (let i = turns.length - 1, seen = 0; i >= 0 && seen < 3; i--) {
    if (turns[i].role !== "user") continue;
    seen++;
    if (!turns[i].pictures?.length) continue;
    const justBefore = i === asked;
    if (!(ABOUT_A_PICTURE.test(question) || (justBefore && !SMALL_TALK.test(question)))) return null;
    return { pictures: turns[i].pictures, said: turns.slice(i, i + 2).map((t) => ({ role: t.role, content: t.content })) };
  }
  return null;
}

const usnsIn = (files) => [...new Set(files.flatMap((f) => f.text.match(USN) || []).map((u) => u.toUpperCase()))].slice(0, 1000);
const unsummarised = (chat) =>
  all("SELECT id, role, content, lookup, files FROM messages WHERE chat_id = ? AND id > ? AND content <> '' ORDER BY id", chat.id, chat.summary_upto).map((m) => ({
    id: m.id,
    role: m.role,
    content: forModel(m.content, m.lookup && JSON.parse(m.lookup), m.files && JSON.parse(m.files)),
  }));

// Runs the database search for a question, if it is one. `previous` is what the last search in
// the chat was, for follow-ups. A failure here must never stop the chat: the model then answers alone.
function lookUp(question, previous, id, usns = [], decided = {}) {
  try {
    const found = answerFromDatabase(question, previous, { usns, decided });
    if (!found) return null;
    if (found.clarify) {
      // more than one reading finds people: the person is asked, nothing is assumed
      log.info("asked which reading is meant", { id, options: found.clarify.options.length });
      const asked = { clarify: found.clarify };
      Object.defineProperty(asked, "unsure", { value: { weak: found.weak, stray: [], state: found.clarify.state }, enumerable: false });
      return asked;
    }
    log.info("database lookup", { id, kind: found.page.kind, matched: found.page.total, ms: found.page.ms, notes: found.page.notes.length });
    // Kept with the chat: a preview (the answer and the first rows), what the model is told, and
    // how to run the search again. The full table is fetched afresh when the side panel opens.
    const kept = { page: preview(found.page), context: found.context, remember: found.remember, reading: found.reading, before: previous };
    // for the caller only, not kept with the chat: how firm the reading is and what it could not place
    Object.defineProperty(kept, "unsure", { value: { weak: found.weak, stray: found.stray, state: found.state }, enumerable: false });
    return kept;
  } catch (err) {
    log.error("database lookup failed", { id }, err);
    return null;
  }
}

// The word rules first; then the meaning model (semantic.js) wherever the rules are unsure:
//  - a reading that rests only on a spelling "correction" or a half-matched name is dropped if
//    the message does not read like a question for the database at all;
//  - a word the data does not contain is matched by meaning ("lawyers": the School of Law), and
//    what that finds is put to the person as a question, never applied for them;
//  - a message the rules could make nothing of, but that reads like a database question, is
//    reworded by the chat model, and the rewording offered the same way.
async function lookUpWithMeaning(question, previous, id, usns = [], decided = {}, signal = null) {
  const found = lookUp(question, previous, id, usns, decided);
  const quick = found ? null : glance(question, previous);
  if (quick?.chat) return null; // it asks for writing or explaining
  try {
    if (found?.unsure.weak) {
      const likeness = await searchLikeness(question);
      if (likeness !== null && likeness <= 2) { // most of the messages it resembles are chat
        log.info("a weak reading was dropped: the message does not read like a search", { id, likeness });
        return null;
      }
    }
    const stray = found ? (found.clarify ? [] : found.unsure.stray || []) : quick.rest;
    let likeness = null;
    if (!found) {
      likeness = await searchLikeness(question);
      if (likeness === null || likeness < 3) return null; // ordinary chat
    }
    const state = found?.unsure.state || { question, decided, before: previous, usns };
    if (stray.length && !Object.keys(decided).some((k) => k.startsWith("word:"))) {
      const options = [];
      const pieces = [...stray.slice(0, 3).map((word) => [word]), ...(stray.length > 1 ? [stray.slice(0, 4)] : [])];
      for (const piece of pieces) {
        for (const meaning of await meaningsOf(piece.join(" "))) {
          // the word (or words) are read as that meaning; does the question then find anyone?
          const decide = Object.fromEntries(piece.map((word, i) => [`word:${word}`, i === 0 ? meaning.say : "the"]));
          let tried = null;
          try {
            tried = answerFromDatabase(question, previous, { usns, decided: { ...decided, ...decide }, noGuessing: true });
          } catch {
            // this meaning does not make a search that can be run
          }
          const label = `“${piece.join(" ")}” as: ${meaning.title}`;
          if (tried && !tried.clarify && tried.page.total > 0 && !options.some((o) => o.label.endsWith(meaning.title))) options.push({ label, detail: tried.page.headline, decide });
        }
      }
      if (options.length) {
        log.info("asked what a word means, from matches by meaning", { id, options: options.length });
        const without = found && !found.clarify && found.page.total > 0 ? [{ label: `Leave “${stray.join(" ")}” out`, detail: found.page.headline, decide: { ignore: "yes", ...Object.fromEntries(stray.map((word) => [`word:${word}`, "the"])) } }] : [];
        return { clarify: { text: `Nothing in the data is called “${stray.slice(0, 4).join(" ")}”. Going by meaning, the closest things are below. Did you mean one of them?`, options: [...options.slice(0, 4), ...without], state } };
      }
    }
    if (!found && likeness >= 4 && !signal?.aborted) {
      const idea = await rewordedSearch(question, previous, usns, signal);
      if (idea) {
        log.info("offered a reworded search for a message the rules could not read", { id });
        return { clarify: { text: "I could not read that as a search the way it is worded. Is this what you meant?", options: [idea], state: { question, decided: {}, before: previous, usns } } };
      }
    }
  } catch (err) {
    log.warn("the meaning model could not be consulted", { id, reason: clean(err.message, 200) });
  }
  return found;
}

// The person picked one of the options the app offered (a reading of their question, or another
// way to take it). The pick carries the question it belongs to and the choices made so far.
function lookUpPick(pick, id) {
  const state = pick?.state && typeof pick.state === "object" ? pick.state : {};
  const question = typeof pick.question === "string" && pick.question.trim() ? pick.question.trim().slice(0, 600) : typeof state.question === "string" ? state.question.slice(0, 600) : "";
  if (!question) return null;
  const before = state.before && typeof state.before === "object" ? state.before : null;
  const usns = Array.isArray(state.usns) ? state.usns.filter((u) => typeof u === "string").slice(0, 1000) : [];
  // a reworded question starts from scratch; otherwise the choices so far are kept and this one added
  const decided = pick.question ? {} : { ...(state.decided && typeof state.decided === "object" ? state.decided : {}), ...(pick.decide && typeof pick.decide === "object" ? pick.decide : {}) };
  return lookUp(question, before, id, usns, decided);
}

// Last resort for a search that found nobody and has no better idea to offer: the chat model
// rewords the question. Its wording is only ever offered to the person, never run for them,
// because it changes names and drops details often enough to matter.
const REWORD =
  "Rewrite the request below as one short, plainly worded search of a university's student and alumni records. " +
  "Fix spelling. Keep every name, number and year exactly as given. Do not answer it and do not add anything. Reply with the rewritten request only.";
async function rewordedSearch(question, before, usns, signal) {
  try {
    const res = await callModel([{ role: "system", content: REWORD }, { role: "user", content: question }], { stream: false, maxTokens: 60, signal });
    lastRead = "";
    const text = ((await res.json()).message?.content || "").split("\n")[0].replace(/^[\s"“”'`*-]+|[\s"“”'`*]+$/g, "").slice(0, 300);
    if (!text || text.toLowerCase() === question.trim().toLowerCase()) return null;
    const found = answerFromDatabase(text, before, { usns });
    if (!found || found.clarify || found.weak || !(found.page.total > 0) || !Object.keys(found.reading.filters).length) return null;
    return { label: `Search for “${text}” instead`, detail: found.page.headline, question: text };
  } catch (err) {
    if (!signal?.aborted) log.warn("could not reword an empty search", { reason: clean(err.message, 200) });
    return null;
  }
}

// What the page is told about a chat.
const describe = (chat) => ({
  id: chat.id,
  title: chat.title,
  mode: chat.mode === "admin" ? "admin" : "normal",
  created_at: chat.created_at,
  updated_at: chat.updated_at,
  archived: Boolean(chat.archived_at),
  summary: chat.summary,
  summary_upto: chat.summary_upto,
  continued_from: chat.continued_from,
  context: { used: chat.context_tokens, limit: CHAT_CONTEXT, compress_at: COMPRESS_AT },
});

const titleFrom = (text) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 48 ? `${line.slice(0, 47)}…` : line;
};

// ---------------------------------------------------------------- sizes

// A deliberately high guess, used only until the model reports the real count.
const estimate = (text) => Math.ceil(String(text).length / 3.5) + 6;
const estimateAll = (messages) => messages.reduce((sum, m) => sum + estimate(m.content), 0);

// The newest messages that fit in `budget` tokens (always at least the last one).
function newestThatFit(messages, budget) {
  let used = 0;
  let start = messages.length;
  while (start > 0) {
    const size = estimate(messages[start - 1].content);
    if (start < messages.length && used + size > budget) break;
    used += size;
    start--;
  }
  return messages.slice(start);
}

// Exactly what the model is given for a chat.
function contextFor(chat, messages) {
  const base = chat?.mode === "admin" ? ADMIN_SYSTEM : SYSTEM;
  const system = chat?.summary
    ? `${base}\n\nSummary of the earlier part of this conversation (you can no longer see those messages):\n${chat.summary}`
    : base;
  return [{ role: "system", content: system }, ...messages.map((m) => ({ role: m.role, content: m.content }))];
}

// ---------------------------------------------------------------- the model

const UNREACHABLE = "The local model is not reachable. Check that Ollama is running.";

async function callModel(messages, { stream, maxTokens, signal, picture = false }) {
  let res;
  try {
    res = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: picture ? VISION_MODEL : CHAT_MODEL,
        stream,
        think: false,
        keep_alive: picture ? "10m" : -1, // the chat model stays in memory; the first reply after a load is slow
        options: { num_ctx: picture ? 4096 : CHAT_CONTEXT, num_predict: maxTokens }, // same num_ctx every time, or Ollama reloads the model
        messages,
      }),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    log.error("model not reachable", { url: OLLAMA_URL, reason: err.cause?.code || err.message });
    throw new Error(UNREACHABLE);
  }
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    if (picture && res.status === 404) {
      throw new Error(`Reading pictures needs the vision model, which is not installed on this computer. In a terminal, run: ollama pull ${VISION_MODEL}`);
    }
    log.error("model returned an error", { status: res.status, reason: clean(detail.error, 200) });
    throw new Error(detail.error || `The model returned an error (${res.status})`);
  }
  return res;
}

// Loads the model into memory (an empty conversation makes Ollama load and do nothing else).
async function loadModel() {
  const started = Date.now();
  await (await callModel([], { stream: false, maxTokens: 1 })).json();
  return (Date.now() - started) / 1000;
}

// Called once when the backend starts, so the first question does not wait for a load.
export function preloadModel() {
  preloadMeanings();
  loadModel().then(
    (seconds) => log.info("Chat model loaded and kept in memory", { model: CHAT_MODEL, context: CHAT_CONTEXT, seconds: seconds.toFixed(1) }),
    (err) => log.warn("Chat model could not be loaded yet", { reason: err.message })
  );
}

// Which conversation the model read last. Continuing it is instant; any other one is re-read.
let lastRead = "";

async function summarise(chat, messages, signal) {
  // Asked on top of the conversation exactly as the model last read it, so only the request is new.
  const res = await callModel([...contextFor(chat, messages), { role: "user", content: SUMMARY_ASK }], {
    stream: false,
    maxTokens: MAX_SUMMARY,
    signal,
  });
  const summary = (await res.json()).message?.content?.trim();
  lastRead = "";
  if (!summary) throw new Error("The model returned an empty summary");
  return summary;
}

// Replaces the older part of a chat by a summary, for the model only. `unread` is the number of
// newest messages the model has not answered yet (the question being sent). Returns the updated
// chat, or null when there is too little to fold away.
async function compress(chat, signal, unread = 0) {
  const pending = unsummarised(chat);
  const read = unread ? pending.slice(0, -unread) : pending;
  const kept = newestThatFit(read, KEEP_RECENT);
  const folded = read.slice(0, read.length - kept.length);
  if (folded.length < 2) return null;

  const started = Date.now();
  const summary = await summarise(chat, read, signal);
  const after = [...kept, ...pending.slice(read.length)];
  run(
    "UPDATE chats SET summary = ?, summary_upto = ?, context_tokens = ? WHERE id = ?",
    summary,
    folded.at(-1).id,
    estimateAll(contextFor({ summary }, after)),
    chat.id
  );
  log.info("chat compressed", {
    chat: chat.id,
    folded: folded.length,
    kept: kept.length,
    summary_chars: summary.length,
    seconds: ((Date.now() - started) / 1000).toFixed(1),
  });
  return getChat(chat.id);
}

// ---------------------------------------------------------------- routes

export const chatRouter = express.Router();

chatRouter.post("/chat/warm", async (req, res) => {
  try {
    const seconds = await loadModel();
    res.json({ ready: true, model: CHAT_MODEL, context: CHAT_CONTEXT, seconds });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Whether pictures can be read here: only if the vision model has been downloaded.
chatRouter.get("/chat/abilities", async (req, res) => {
  try {
    const { models = [] } = await (await fetch(`${OLLAMA_URL}/api/tags`)).json();
    res.json({ pictures: models.some((m) => m.name === VISION_MODEL || m.name.startsWith(`${VISION_MODEL}:`)), visionModel: VISION_MODEL });
  } catch {
    res.json({ pictures: false, visionModel: VISION_MODEL });
  }
});

// ?mode=normal or ?mode=admin lists only those chats: the page keeps the two histories apart.
chatRouter.get("/chats", (req, res) => {
  const mode = ["normal", "admin"].includes(req.query.mode) ? req.query.mode : null;
  const chats = all(
    `SELECT c.id, c.title, c.mode, c.updated_at, c.archived_at IS NOT NULL AS archived,
            (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) AS messages
     FROM chats c WHERE ? IS NULL OR c.mode = ? ORDER BY c.updated_at DESC, c.id DESC`,
    mode,
    mode
  );
  res.json({ chats: chats.map((c) => ({ ...c, archived: Boolean(c.archived) })) });
});

// Looks up the chat named in the address, or answers 404.
function chatOr404(req, res) {
  const chat = getChat(Number(req.params.id));
  if (!chat) res.status(404).json({ error: "This chat no longer exists." });
  return chat;
}

chatRouter.get("/chats/:id", (req, res) => {
  const chat = chatOr404(req, res);
  if (!chat) return;
  res.json({
    chat: describe(chat),
    messages: all("SELECT id, role, content, status, tokens, seconds, created_at, lookup, files, request FROM messages WHERE chat_id = ? ORDER BY id", chat.id).map((m) => ({
      ...m,
      request: m.request ? describeRequest(m.request) : null, // a change prepared by this answer, as it stands now
      files: m.files ? JSON.parse(m.files).map(({ name, kind, cut, data }) => ({ name, kind, cut, preview: kind === "image" && data ? `data:image/jpeg;base64,${data}` : undefined })) : null,
      // on a question: the result found for it. On a reply: the question the app put to the person.
      lookup: m.lookup && m.role === "user" ? (({ page, reading, before }) => ({ page, reading, before }))(JSON.parse(m.lookup)) : null,
      ask: m.lookup && m.role === "assistant" ? JSON.parse(m.lookup).ask ?? null : null,
    })),
  });
});

// Rename, archive or unarchive.
chatRouter.patch("/chats/:id", (req, res) => {
  const chat = chatOr404(req, res);
  if (!chat) return;
  if (typeof req.body?.title === "string") {
    const title = req.body.title.replace(/\s+/g, " ").trim().slice(0, 80);
    if (!title) return res.status(400).json({ error: "A chat needs a name." });
    run("UPDATE chats SET title = ? WHERE id = ?", title, chat.id);
  }
  if (typeof req.body?.archived === "boolean") {
    run("UPDATE chats SET archived_at = ? WHERE id = ?", req.body.archived ? now() : null, chat.id);
    log.info(req.body.archived ? "chat archived" : "chat unarchived", { chat: chat.id });
  }
  res.json({ chat: describe(getChat(chat.id)) });
});

// Turns a normal chat into an admin chat. There is no way back, by design: no route sets a chat
// to 'normal' again (the rename/archive route above ignores "mode"). An admin chat holds requests
// to change data, and those stay where changes are made.
chatRouter.post("/chats/:id/admin", (req, res) => {
  const chat = chatOr404(req, res);
  if (!chat) return;
  if (chat.mode === "admin") return res.status(409).json({ error: "This is already an admin chat." });
  run("UPDATE chats SET mode = 'admin', updated_at = ? WHERE id = ?", now(), chat.id);
  if (lastRead.startsWith(`${chat.id}:`)) lastRead = ""; // the model reads it again, under the admin instructions
  log.info("chat converted to an admin chat", { chat: chat.id });
  res.json({ chat: describe(getChat(chat.id)) });
});

// Deleting is permanent: the chat and all its messages are removed from the file.
// (Deleting an admin chat does not undo its changes: those are kept in the change log.)
chatRouter.delete("/chats/:id", (req, res) => {
  const chat = chatOr404(req, res);
  if (!chat) return;
  run("DELETE FROM chats WHERE id = ?", chat.id);
  if (lastRead.startsWith(`${chat.id}:`)) lastRead = "";
  log.info("chat deleted", { chat: chat.id });
  res.status(204).end();
});

// "Compress now": fold the older messages into a summary without waiting for the limit.
chatRouter.post("/chats/:id/compress", async (req, res) => {
  const chat = chatOr404(req, res);
  if (!chat) return;
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  try {
    const updated = await compress(chat, controller.signal);
    if (!updated) return res.status(409).json({ error: "This chat is still short enough: there is nothing to compress yet." });
    res.json({ chat: describe(updated) });
  } catch (err) {
    if (controller.signal.aborted) return;
    log.error("compress failed", { chat: chat.id, reason: clean(err.message, 200) });
    res.status(502).json({ error: err.message });
  }
});

// "Continue in a new chat": a fresh chat that starts from a summary of this one.
chatRouter.post("/chats/:id/continue", async (req, res) => {
  const chat = chatOr404(req, res);
  if (!chat) return;
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  try {
    const pending = unsummarised(chat);
    if (!pending.length && !chat.summary) return res.status(409).json({ error: "There is nothing to continue from yet." });
    const summary = pending.length ? await summarise(chat, pending, controller.signal) : chat.summary;
    const next = createChat(`${chat.title.replace(/ \(continued\)$/, "").slice(0, 66)} (continued)`, { summary, continuedFrom: chat.id, mode: chat.mode });
    log.info("chat continued in a new one", { from: chat.id, to: next.id, summary_chars: summary.length });
    res.json({ chat: describe(next) });
  } catch (err) {
    if (controller.signal.aborted) return;
    log.error("continue failed", { chat: chat.id, reason: clean(err.message, 200) });
    res.status(502).json({ error: err.message });
  }
});

// Ask a question. Body: { chatId, text } for a saved chat (chatId null starts a new one), or
// { temporary: true, messages: [...] } for a chat the page keeps to itself.
//
// The answer is sent as server-sent events, one JSON object per "data:" line. Web filtering on
// this machine (Sophos) holds every other streamed format back until the reply is complete, and
// "no-transform" keeps compression from doing the same.
chatRouter.post("/chat", async (req, res) => {
  const temporary = req.body?.temporary === true;
  let chat = null;
  let userMessageId = null;
  let history = [];
  let found = null; // what the database returned for this question, if it was a search
  let question = "";
  let attached = { files: [], pictures: [] };
  let again = null; // an earlier picture this question is about
  // Set when the app itself answers a message about changing records: in an admin chat with a
  // request to confirm (admin.js), in any other chat by saying where changes are made.
  let changing = null;

  // Stop everything when the browser stops listening (Stop button, Esc, closed tab, switched chat).
  // Set up before any slow step, so a stop during the first checks is not missed.
  const controller = new AbortController();
  res.on("close", () => controller.abort());

  if (temporary) {
    // The page holds a temporary chat itself, including what earlier searches returned.
    const sent = (Array.isArray(req.body?.messages) ? req.body.messages : []).filter(
      (m) => ["user", "assistant"].includes(m?.role) && typeof m.content === "string" && m.content.trim()
    );
    if (sent.at(-1)?.role !== "user") return res.status(400).json({ error: "No message to send" });
    const earlier = sent.slice(0, -1).findLast((m) => m.role === "user" && m.lookup?.remember);
    const pick = req.body.pick && typeof req.body.pick === "object" ? req.body.pick : null;
    question = sent.at(-1).content.slice(0, MAX_MESSAGE_CHARS);
    attached = attachmentsOf(sent.at(-1).attachments);
    // a picture is a question for the vision model, never a database search
    const turns = sent.slice(0, -1).map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE_CHARS), pictures: m.role === "user" ? attachmentsOf(m.attachments).pictures : [] }));
    const nothingNew = !attached.pictures.length && !attached.files.length;
    // a question that names a picture is about the picture, whatever else it could be read as
    if (nothingNew && ABOUT_A_PICTURE.test(question)) again = earlierPicture(turns, question);
    if (!attached.pictures.length && looksLikeChange(question)) changing = { reply: READ_ONLY_CHAT, request: null };
    if (pick) [changing, again] = [null, null]; // a pick answers the app's own question: it is a search
    found = pick ? lookUpPick(pick, req.id) : changing || attached.pictures.length || again ? null : await lookUpWithMeaning(question, earlier?.lookup.remember ?? null, req.id, usnsIn(attached.files), {}, controller.signal);
    if (!found && !again && nothingNew) {
      again = earlierPicture(turns, question);
    }
    if (changing) again = null;
    history = sent.map((m, i) => {
      const lookup = i === sent.length - 1 ? (found?.clarify ? null : found) : typeof m.lookup?.context === "string" ? { context: m.lookup.context.slice(0, 6000) } : null;
      const files = i === sent.length - 1 ? [...attached.files, ...attached.pictures.map((p) => ({ name: p.name, kind: "image" }))] : attachmentsOf(m.attachments).files;
      return { role: m.role, content: m.role === "user" ? forModel(m.content.slice(0, MAX_MESSAGE_CHARS), lookup, files) : m.content.slice(0, MAX_MESSAGE_CHARS) };
    });
  } else {
    const text = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, MAX_MESSAGE_CHARS) : "";
    if (!text) return res.status(400).json({ error: "No message to send" });
    if (req.body.chatId === null || req.body.chatId === undefined) {
      chat = createChat(titleFrom(text), { mode: req.body.mode === "admin" ? "admin" : "normal" }); // only a new chat takes its mode from the page
    } else {
      chat = getChat(Number(req.body.chatId));
      if (!chat) return res.status(404).json({ error: "This chat no longer exists." });
    }
    const last = get("SELECT lookup FROM messages WHERE chat_id = ? AND role = 'user' AND lookup IS NOT NULL ORDER BY id DESC LIMIT 1", chat.id);
    const pick = req.body.pick && typeof req.body.pick === "object" ? req.body.pick : null;
    question = text;
    attached = attachmentsOf(req.body.attachments);
    const nothingNew = !attached.pictures.length && !attached.files.length;
    const turns = nothingNew
      ? all("SELECT role, content, files FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 8", chat.id)
          .reverse()
          .map((m) => ({ role: m.role, content: m.content, pictures: m.files ? JSON.parse(m.files).filter((f) => f.kind === "image" && f.data) : [] }))
      : [];
    // a question that names a picture is about the picture, whatever else it could be read as
    if (nothingNew && ABOUT_A_PICTURE.test(text)) again = earlierPicture(turns, text);
    if (chat.mode === "admin" && !attached.pictures.length && !pick) {
      // read by fixed rules, never by the model; null when the message is not about changing data.
      // (Not for a pick: preparing a request closes any older one in the chat, and a pick is a search.)
      changing = adminReply(text, { chatId: chat.id, previous: last ? JSON.parse(last.lookup).remember : null, usns: usnsIn(attached.files) });
    } else if (chat.mode !== "admin" && !attached.pictures.length && looksLikeChange(text)) {
      changing = { reply: READ_ONLY_CHAT, request: null };
    }
    if (pick) [changing, again] = [null, null]; // a pick answers the app's own question: it is a search
    found = pick ? lookUpPick(pick, req.id) : changing || attached.pictures.length || again ? null : await lookUpWithMeaning(text, last ? JSON.parse(last.lookup).remember : null, req.id, usnsIn(attached.files), {}, controller.signal);
    if (!found && !again && nothingNew) again = earlierPicture(turns, text);
    if (changing) again = null;
    userMessageId = addMessage(chat.id, "user", text, {
      lookup: found?.clarify ? null : found,
      files: [...attached.files, ...attached.pictures.map((p) => ({ name: p.name, kind: "image", data: p.data.length <= KEEP_PICTURE_CHARS ? p.data : undefined }))],
    });
  }

  const started = Date.now();
  const id = req.id;
  const picture = attached.pictures.length > 0 || Boolean(again);
  log.info("question received", { id, chat: chat?.id ?? "temporary", model: picture ? VISION_MODEL : CHAT_MODEL, files: attached.files.length, pictures: attached.pictures.length, earlier_picture: again ? "yes" : undefined });

  // Stopped while the question was still being worked out: it is kept, and nothing more is done.
  if (controller.signal.aborted) {
    log.info("stopped before an answer was started", { id, chat: chat?.id ?? "temporary" });
    return res.end();
  }

  res.set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform" });
  res.flushHeaders();
  const send = (obj) => res.writable && res.write(`data: ${JSON.stringify(obj)}\n\n`);

  let reply = "";
  let finish = null; // the model's closing line, with the real token counts
  let promptSize = 0;
  let direct = false; // answered from the database, without the model
  let silent = false; // the model stopped producing words and was ended
  let watchdog = null;
  const allow = (seconds) => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      silent = true;
      controller.abort();
    }, seconds * 1000);
  };
  try {
    let messages;
    if (changing) {
      // Worded by the app. A request, when there is one, travels with it for the page to show
      // as a card with the two confirmations. Nothing has been written at this point.
      send({ chat: chat ? describe(chat) : undefined, userMessageId });
      const soFar = temporary ? contextFor(null, history) : contextFor(chat, unsummarised(chat));
      promptSize = chat?.context_tokens ? chat.context_tokens + estimate(soFar.at(-1).content) : estimateAll(soFar);
      reply = changing.reply;
      send({ delta: reply, request: changing.request ?? undefined });
      direct = true;
    } else if (found?.clarify) {
      // The question can be read more than one way and each way finds people: ask, do not assume.
      send({ chat: chat ? describe(chat) : undefined, userMessageId, clarify: found.clarify });
      const soFar = temporary ? contextFor(null, history) : contextFor(chat, unsummarised(chat));
      promptSize = chat?.context_tokens ? chat.context_tokens + estimate(soFar.at(-1).content) : estimateAll(soFar);
      reply = found.clarify.text;
      send({ delta: reply });
      direct = true;
    } else if (found) {
      // A search: the table and the answer are sent at once. The answer is worded here from the
      // result, because the model misquoted results in testing and takes several seconds.
      send({ chat: chat ? describe(chat) : undefined, userMessageId, lookup: { page: found.page, reading: found.reading, before: found.before }, lookupState: temporary ? { context: found.context, remember: found.remember } : undefined });
      const soFar = temporary ? contextFor(null, history) : contextFor(chat, unsummarised(chat));
      promptSize = chat?.context_tokens ? chat.context_tokens + estimate(soFar.at(-1).content) : estimateAll(soFar);
      reply = found.page.answer;
      send({ delta: reply });
      direct = true;
      // Nobody was found and leaving parts out does not help either: one more try, with the
      // question reworded by the chat model. If that finds people it is offered, not applied.
      if (found.page.total === 0 && !found.page.suggestions?.length && !controller.signal.aborted) {
        send({ status: "rewording" });
        const idea = await rewordedSearch(question, found.before, found.reading?.filters?.usn_list || [], controller.signal);
        if (idea) {
          found.page.suggestions = [idea];
          found.page.state = { question, decided: {}, before: found.before, usns: found.reading?.filters?.usn_list || [] };
          if (userMessageId) run("UPDATE messages SET lookup = ? WHERE id = ?", JSON.stringify(found), userMessageId);
          send({ suggestions: found.page.suggestions, state: found.page.state });
        }
      }
    } else if (temporary) {
      const kept = newestThatFit(history, COMPRESS_AT - estimate(SYSTEM));
      if (kept.length < history.length) send({ forgotten: history.length - kept.length });
      messages = contextFor(null, kept);
    } else {
      send({ chat: describe(chat), userMessageId });
      const size = chat.context_tokens
        ? chat.context_tokens + estimate(question)
        : estimateAll(contextFor(chat, unsummarised(chat)));
      if (size > COMPRESS_AT) {
        send({ status: "compressing" });
        try {
          const compressed = await compress(chat, controller.signal, 1);
          if (compressed) {
            chat = compressed;
            send({ chat: describe(chat) });
          }
        } catch (err) {
          if (controller.signal.aborted) throw err;
          log.warn("could not compress before answering; continuing with the full chat", { id, chat: chat.id, reason: clean(err.message, 200) });
        }
      }
      messages = contextFor(chat, unsummarised(chat));
    }

    if (!direct) {
    promptSize = estimateAll(messages);
    const readKey = temporary ? "temporary" : `${chat.id}:${chat.summary_upto}`;
    if (picture) {
      send({ status: "looking" });
    } else if (!temporary && lastRead !== readKey && promptSize > 600) {
      send({ status: "reading", seconds: Math.round(promptSize / READ_SPEED) });
    }

    allow(FIRST_WORD_SECONDS + promptSize / READ_SPEED);
    // A picture goes to the vision model on its own, with just the question. Its answer joins the
    // chat as text, which is how the chat model knows about it afterwards.
    const upstream = picture
      ? await callModel(
          again
            ? [
                { role: "system", content: VISION_SYSTEM },
                ...again.said.map((turn, i) => (i === 0 ? { ...turn, images: again.pictures.map((p) => p.data) } : turn)),
                { role: "user", content: question },
              ]
            : [{ role: "system", content: VISION_SYSTEM }, { role: "user", content: question, images: attached.pictures.map((p) => p.data) }],
          { stream: true, maxTokens: MAX_REPLY, signal: controller.signal, picture: true }
        )
      : await callModel(messages, { stream: true, maxTokens: MAX_REPLY, signal: controller.signal });
    if (!picture) lastRead = readKey;
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of upstream.body) {
      allow(SILENCE_SECONDS);
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        const part = JSON.parse(line);
        if (part.error) throw new Error(part.error);
        if (part.message?.content) {
          reply += part.message.content;
          send({ delta: part.message.content });
        }
        if (part.done) finish = part;
      }
    }
    }
  } catch (err) {
    if (silent) {
      log.warn("the model went silent and was ended", { id, chat: chat?.id ?? "temporary", chars: reply.length });
      send({ error: reply ? "The model stopped responding, so the answer was ended here. What it had written is kept." : "The model did not respond in time, so the answer was ended. Please try again." });
    } else if (!controller.signal.aborted) {
      log.error("reply failed", { id, chat: chat?.id ?? "temporary", chars: reply.length, reason: clean(err.message, 200) });
      send({ error: err.message === UNREACHABLE || !reply ? err.message : "The reply was cut off. Please try again." });
    }
  }

  clearTimeout(watchdog);
  // Keep whatever was written, even if it was stopped half way.
  const seconds = finish ? (finish.total_duration ?? 0) / 1e9 : (Date.now() - started) / 1000;
  const tokens = finish?.eval_count ?? null;
  // the vision model's own counts say nothing about how much the chat model is holding
  const used = finish && !picture ? (finish.prompt_eval_count ?? 0) + (finish.eval_count ?? 0) : promptSize + estimate(reply);
  let messageId = null;
  if (chat && !getChat(chat.id)) chat = null; // deleted while the model was answering
  if (chat) {
    if (reply.trim()) {
      messageId = addMessage(chat.id, "assistant", reply, {
        status: changing ? "admin" : found?.clarify ? "question" : direct ? "database" : finish ? "done" : "stopped", // "admin": written by the app about a change; "question": the app asking which reading is meant
        lookup: found?.clarify ? { ask: found.clarify } : null,
        tokens,
        seconds,
        request: changing?.request?.id ?? null,
      });
    }
    // stopped before the model was even asked (e.g. while compressing): the old size still stands
    if (promptSize) run("UPDATE chats SET context_tokens = ? WHERE id = ?", used, chat.id);
    chat = getChat(chat.id);
  }
  log.info(changing ? (changing.request ? "change prepared for confirmation" : "answered by the app about changing data") : direct ? "answered from the database" : finish ? "reply finished" : controller.signal.aborted ? "reply stopped" : "reply ended early", {
    id,
    chat: chat?.id ?? "temporary",
    tokens,
    chars: reply.length,
    held: used,
    seconds: ((Date.now() - started) / 1000).toFixed(1),
  });
  if (finish || direct) {
    send({
      done: true,
      fromDatabase: direct && !changing,
      asked: Boolean(found?.clarify),
      fromAdmin: Boolean(changing),
      tokens,
      seconds,
      messageId,
      chat: chat ? describe(chat) : undefined,
      context: { used, limit: CHAT_CONTEXT, compress_at: COMPRESS_AT },
    });
  }
  res.end();
});
