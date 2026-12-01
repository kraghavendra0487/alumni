import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "./logger.js";

const log = createLogger("db");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, "data");
mkdirSync(dataDir, { recursive: true });

// ALUMNI_DB points the app at another file (the import script reads the same variable).
// Used to try things out on a copy, never on the real data.
export const DB_PATH = process.env.ALUMNI_DB || path.join(dataDir, "alumni.db");

const db = new DatabaseSync(DB_PATH);

db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;");

// Tables are defined in schema.sql (shared with the import script).
// The data itself is loaded from the spreadsheets with:  npm run import
db.exec(readFileSync(path.join(__dirname, "schema.sql"), "utf8"));

// student_summary is a ready-to-display copy of the data that the list page reads.
export function rebuildSummary() {
  db.exec("BEGIN");
  try {
    db.exec(readFileSync(path.join(__dirname, "summary.sql"), "utf8"));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

const students = db.prepare("SELECT COUNT(*) AS n FROM students").get().n;
const summarised = db.prepare("SELECT COUNT(*) AS n FROM student_summary").get().n;
if (students !== summarised) {
  const started = Date.now();
  rebuildSummary();
  log.info("Rebuilt the student list summary", { students, was: summarised, ms: Date.now() - started });
}
if (students === 0) log.warn("The database has no students yet. Load the spreadsheets with: npm run import");

export default db;
