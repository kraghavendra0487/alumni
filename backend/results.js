// What the side panel of the chat page needs: the full table behind an answer, a search run
// again from edited wording, and a query the person edited by hand.
//
// Everything here only reads the alumni database. Never log the question or the query text:
// both can contain names.

import express from "express";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { answerFromDatabase, runSearch } from "./ask.js";
import { DB_PATH } from "./db.js";
import { clean, createLogger } from "./logger.js";

const log = createLogger("results");
const MAX_SQL_ROWS = 500;
const SQL_SECONDS = 8; // a hand-written query that runs longer is stopped

export const resultsRouter = express.Router();

const rowsWanted = (value) => Math.min(Math.max(parseInt(value, 10) || 100, 1), 500);

// The full table for a search that was already understood (the reading is stored with the chat).
resultsRouter.post("/ask/run", (req, res) => {
  const reading = req.body?.reading;
  if (!reading || typeof reading !== "object") return res.status(400).json({ error: "No search to run" });
  try {
    const { page } = runSearch(structuredClone(reading), { rows: rowsWanted(req.body.rows) });
    res.json({ page });
  } catch (err) {
    log.warn("stored search could not be run again", { id: req.id, reason: clean(err.message, 200) });
    res.status(400).json({ error: "This search could not be run again. Ask the question once more in the chat." });
  }
});

// The same, from wording the person edited in the panel. `before` is the search this one followed, if any.
resultsRouter.post("/ask", (req, res) => {
  const question = typeof req.body?.question === "string" ? req.body.question.trim().slice(0, 600) : "";
  if (!question) return res.status(400).json({ error: "Type what to search for." });
  try {
    const before = req.body.before && typeof req.body.before === "object" ? req.body.before : null;
    const found = answerFromDatabase(question, before, { rows: rowsWanted(req.body.rows) });
    if (!found) return res.json({ search: false });
    // the wording can be read more than one way: the panel has no buttons for that, so it says how to settle it
    if (found.clarify) return res.json({ search: false, unclear: `${found.clarify.text} Add words to say which: ${found.clarify.options.map((o) => o.label).join(", or ")}.` });
    log.info("search from edited wording", { id: req.id, kind: found.page.kind, matched: found.page.total, ms: found.page.ms });
    res.json({ search: true, page: found.page, reading: found.reading });
  } catch (err) {
    log.error("search from edited wording failed", { id: req.id }, err);
    res.status(500).json({ error: "The search could not be run." });
  }
});

// A query the person edited by hand. Three things keep it from changing anything or hanging the app:
// it must be a single SELECT, it runs on a read-only connection, and on its own thread with a time limit.
resultsRouter.post("/sql", (req, res) => {
  const sql = String(req.body?.sql ?? "").trim().replace(/;\s*$/, "");
  if (!sql) return res.status(400).json({ error: "Type a query first." });
  if (sql.length > 6000) return res.status(400).json({ error: "This query is too long." });
  const bare = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
  if (!/^(select|with)\b/i.test(bare)) return res.status(400).json({ error: "Only SELECT queries run here. This page never changes the database." });
  if (bare.replace(/'(?:[^']|'')*'/g, "").includes(";")) return res.status(400).json({ error: "Run one query at a time." });

  const worker = new Worker(new URL("./sqlWorker.js", import.meta.url), { workerData: { file: DB_PATH, sql, maxRows: MAX_SQL_ROWS } });
  let answered = false;
  const reply = (status, body) => {
    if (answered) return;
    answered = true;
    clearTimeout(timer);
    worker.terminate();
    res.status(status).json(body);
  };
  const timer = setTimeout(() => {
    log.warn("hand-written query stopped: it ran too long", { id: req.id, seconds: SQL_SECONDS });
    reply(408, { error: `The query ran for more than ${SQL_SECONDS} seconds and was stopped. Add a WHERE or a LIMIT.` });
  }, SQL_SECONDS * 1000);
  // Other messages can arrive on this channel first (Node's --watch mode reports the files a
  // thread loads), so only the one carrying the outcome is acted on.
  worker.on("message", (message) => {
    const result = message?.outcome;
    if (!result) return;
    if (result.error) return reply(400, { error: result.error });
    log.info("hand-written query run", { id: req.id, rows: result.rows.length, columns: result.columns.length, ms: result.ms });
    reply(200, result);
  });
  worker.once("error", (err) => reply(500, { error: err.message }));
  res.on("close", () => !answered && reply(499, {}));
});

// The tables and their columns, as a reference beside the query editor.
let tables = null;
resultsRouter.get("/sql/tables", (req, res) => {
  if (!tables) {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map(({ name }) => ({ name, columns: db.prepare(`PRAGMA table_info("${name.replace(/"/g, '""')}")`).all().map((c) => c.name) }));
    db.close();
  }
  res.json({ tables });
});
