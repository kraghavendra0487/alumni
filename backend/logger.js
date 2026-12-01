// Logging for the backend. Every line goes to the terminal and to a daily file
// in backend/logs/ (kept for 14 days).
//
//   LOG_LEVEL=debug   show everything (default: info)
//   NO_COLOR=1        plain text in the terminal
//
// Never pass student data (names, emails, phones, search text, chat text) to the logger.

import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const requested = String(process.env.LOG_LEVEL || "info").toLowerCase();
export const LOG_LEVEL = LEVELS[requested] ? requested : "info";
const threshold = LEVELS[LOG_LEVEL];

export const LOG_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "logs");
const KEEP_DAYS = 14;

const useColor = !process.env.NO_COLOR && (process.stdout.isTTY || Boolean(process.env.FORCE_COLOR));
const COLORS = { debug: "\x1b[90m", info: "\x1b[36m", warn: "\x1b[33m", error: "\x1b[31m" };
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

const pad = (n, width = 2) => String(n).padStart(width, "0");
function stamp(date) {
  return {
    day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`,
  };
}

// key=value pairs; values with spaces are quoted so a line stays easy to search
function formatFields(fields) {
  const parts = [];
  for (const [key, value] of Object.entries(fields || {})) {
    if (value === undefined || value === null || value === "") continue;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    parts.push(`${key}=${/[\s"=]/.test(text) ? JSON.stringify(text) : text}`);
  }
  return parts.join(" ");
}

let fileLogging = true;
try {
  mkdirSync(LOG_DIR, { recursive: true });
  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const name of readdirSync(LOG_DIR)) {
    const file = path.join(LOG_DIR, name);
    if (/^\d{4}-\d{2}-\d{2}\.log$/.test(name) && statSync(file).mtimeMs < cutoff) unlinkSync(file);
  }
} catch (err) {
  fileLogging = false;
  console.error(`Could not prepare the log folder (${err.message}); logging to the terminal only.`);
}

function write(level, scope, message, fields, error) {
  if (LEVELS[level] < threshold) return;
  const { day, time } = stamp(new Date());
  const label = level.toUpperCase().padEnd(5);
  const extra = formatFields(fields);
  const stack = error?.stack ? `\n${String(error.stack).replace(/^/gm, "    ")}` : "";
  const body = `[${scope}] ${message}${extra ? `  ${extra}` : ""}`;

  const line = useColor
    ? `${DIM}${time}${RESET} ${COLORS[level]}${label}${RESET} ${body}${stack ? `${DIM}${stack}${RESET}` : ""}`
    : `${time} ${label} ${body}${stack}`;
  (level === "error" || level === "warn" ? console.error : console.log)(line);

  if (fileLogging) toFile(day, `${day} ${time} ${label} ${body}${stack}\n`);
}

// The file is written in the background (a buffered stream), so logging a
// request costs microseconds instead of a disk write.
let stream = null;
let streamDay = "";
function toFile(day, text) {
  if (day !== streamDay) {
    stream?.end();
    streamDay = day;
    stream = createWriteStream(path.join(LOG_DIR, `${day}.log`), { flags: "a" });
    stream.on("error", (err) => {
      fileLogging = false;
      console.error(`Could not write the log file (${err.message}); logging to the terminal only.`);
    });
  }
  stream.write(text);
}

// Stop the process only after the last log lines have reached the file.
export function exitAfterLogs(code) {
  const exit = () => process.exit(code);
  if (!stream || !fileLogging) return exit();
  setTimeout(exit, 1000).unref();
  stream.end(exit);
}

// A logger for one part of the app:  const log = createLogger("http");  log.info("message", { key: value })
export function createLogger(scope) {
  return {
    debug: (message, fields) => write("debug", scope, message, fields),
    info: (message, fields) => write("info", scope, message, fields),
    warn: (message, fields, error) => write("warn", scope, message, fields, error),
    error: (message, fields, error) => write("error", scope, message, fields, error),
    at: (level, message, fields) => write(LEVELS[level] ? level : "info", scope, message, fields),
  };
}

// Search text can be a person's name, email or phone number: show only its length.
export function safeUrl(url) {
  const [pathname, query = ""] = String(url).split("?");
  if (!query) return pathname;
  const params = new URLSearchParams(query);
  for (const key of ["q", "search", "email", "phone"]) {
    if (params.has(key)) params.set(key, `(${params.get(key).length}-chars)`);
  }
  return `${pathname}?${decodeURIComponent(params.toString())}`;
}

// Text that came from outside (the browser): one line, limited length.
export function clean(value, max = 500) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, max);
}
