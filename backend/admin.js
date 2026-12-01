// Admin mode: the one place where the app changes student records.
//
// A change is never made straight from what was typed. An admin chat message such as
// "change phone of 1RVU22CSE001 to 9876543210" becomes a REQUEST (a row in admin_proposals):
//
//   1. The message is read by fixed rules (never by the language model) into one of a small
//      set of operations: see runOp below. There is no way to run SQL from a message.
//   2. The operations are tried out inside a transaction that is always rolled back. What the
//      person is shown (every line now -> after, and which dashboard numbers move) is measured
//      from that trial, not guessed.
//   3. Confirmation 1: the person ticks that every line was checked.
//   4. Confirmation 2: the person types the confirmation words (for example CHANGE 1RVU22CSE001).
//   5. Only then is it written, and only if the record still looks exactly as it did when the
//      request was prepared. Each student changed gets a row in admin_changes with the values
//      from before, which is what "undo" restores.
//   6. Each request that is written is the next VERSION of the data (1, 2, 3 ...). Any earlier
//      version can be brought back; a full backup and a journal file outside the database keep
//      the track. See "versions, backups and the journal" below.
//
// The data import rebuilds every table from the spreadsheets, so on its own it would wipe
// these changes. admin_changes is never dropped by the import. The import empties the
// import_marker table, and when this file sees it empty it puts every change that is still
// in force back on top of the fresh data (replayAfterImport).
//
// Never log names, USNs or values: counts and request numbers only.

import express from "express";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import db, { DB_PATH, rebuildSummary } from "./db.js";
import { runSearch } from "./ask.js";
import { createLogger } from "./logger.js";

const log = createLogger("admin");
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const MAX_UPDATE = 200; // most students one request may change
export const MAX_DELETE = 25; // most students one request may delete
const REQUEST_MINUTES = 30; // a request that was not confirmed by then is void
const SOURCE = "Admin mode"; // written as the source of a value that was set here

db.exec(`
  CREATE TABLE IF NOT EXISTS admin_proposals (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     INTEGER,                 -- the admin chat it was asked in (chats.db)
    action      TEXT NOT NULL,           -- update | insert | delete | undo | restore
    payload     TEXT NOT NULL,           -- JSON: everything shown for review, and the operations
    status      TEXT NOT NULL,           -- pending | reviewed | applied | cancelled | expired
    note        TEXT,                    -- why it was closed, when that needs saying
    backup      TEXT,                    -- name of the backup file that was current when it was applied
    created_at  TEXT NOT NULL,
    reviewed_at TEXT,
    closed_at   TEXT
  );
  CREATE TABLE IF NOT EXISTS admin_changes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    proposal_id  INTEGER NOT NULL,
    chat_id      INTEGER,
    usn          TEXT NOT NULL,          -- students are known by USN here: row numbers change with every import
    student_name TEXT,
    action       TEXT NOT NULL,          -- update | insert | delete
    ops          TEXT NOT NULL,          -- JSON: the operations, as runOp takes them
    summary      TEXT NOT NULL,          -- the lines that changed, in words, for the change log
    before       TEXT,                   -- JSON: the record as it was (null for an added student)
    state        TEXT NOT NULL DEFAULT 'active',   -- active | undone | superseded
    state_note   TEXT,
    applied_at   TEXT NOT NULL,
    state_at     TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_admin_changes_usn ON admin_changes (usn, id);
`);
// Added with versions. A request that is written gets the next version number of the data.
// A change remembers which request took it back, and, when it repeats an earlier change that
// had been undone, which change that was.
const addColumn = (table, column, type) => {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
};
addColumn("admin_proposals", "version", "INTEGER"); // 1, 2, 3 ... once applied; empty until then
addColumn("admin_changes", "undone_by", "INTEGER"); // the request (admin_proposals.id) that took this change back
addColumn("admin_changes", "redo_of", "INTEGER"); // the first change this one repeats, when it was done again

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

// A problem whose message is meant for the person (anything else is a bug and is logged).
class AdminError extends Error {}
const fail = (message) => {
  throw new AdminError(message);
};

// server.js clears its remembered answers through this after every change.
let notify = () => {};
export function onDataChanged(fn) {
  notify = fn;
}

// ---------------------------------------------------------------- reading a student

const STATUS_LABEL = { graduated: "Graduated", current: "Current student", unknown: "Unknown" };
const LINKEDIN_LABEL = { verified: "Verified", unverified: "Found, not verified", review: "Needs review", not_found: "Searched, not found" };
const CONTACT_LABEL = { phone: "Phone", personal_email: "Personal email", college_email: "College email", alumni_email: "Alumni email" };
const CONTACT_MANY = { phone: "Other phones", personal_email: "Other personal emails", college_email: "Other college emails", alumni_email: "Other alumni emails" };

const STUDENT_COLUMNS = [
  "full_name", "first_name", "middle_name", "last_name", "name_note", "gender", "date_of_birth",
  "specialization", "previous_degree", "admission_year", "expected_completion_year", "status",
];
const GRADUATION_COLUMNS = ["degree", "major", "minor", "cgpa", "rank_award", "early_exit"];
// The tables that hang off a student, and the columns that make up a row.
const CHILDREN = {
  contacts: { table: "contacts", columns: ["type", "value", "is_primary", "source_file", "source_sheet"] },
  graduations: { table: "graduations", columns: ["graduation_year", "degree", "major", "minor", "cgpa", "credits", "rank_award", "early_exit", "source_file", "source_sheet"] },
  linkedin: { table: "linkedin_profiles", columns: ["effort", "status", "url", "search_pass", "evidence", "match_score", "education_line", "note", "is_preferred", "source_file", "source_sheet"] },
  employment: { table: "employment", columns: ["kind", "company", "role", "description", "job_type", "internship_duration", "internship_stipend", "salary", "offer_status", "source_file", "source_sheet"] },
};
const ALL_SECTIONS = ["student", ...Object.keys(CHILDREN)];

const byUsn = (usn) => get("SELECT id, usn, full_name FROM students WHERE usn = ?", usn);
const programs = () => all("SELECT id, level, code, name, school, school_code FROM programs ORDER BY id");
// A program is remembered by level and code: its row number can change with an import.
const programId = (ref) => (ref ? get("SELECT id FROM programs WHERE level = ? AND code = ?", ref.level, ref.code)?.id ?? null : null);
const latestGraduation = (id) => get("SELECT id, graduation_year FROM graduations WHERE student_id = ? ORDER BY graduation_year DESC LIMIT 1", id);
const firstJob = (id) => get("SELECT id, company, role FROM employment WHERE student_id = ? ORDER BY id LIMIT 1", id);

// The part of a LinkedIn address that names the profile (the same rule as server.js and the import).
const linkedinSlug = (url) => {
  const text = String(url).toLowerCase();
  const found = text.match(/linkedin\.com\/(?:in|pub)\/([^/?#\s]+)/);
  return (found ? found[1] : text).replace(/^[/\s]+|[/\s]+$/g, "");
};

// Everything stored about one student, without row numbers: what "undo" puts back, and what
// is compared to see whether a record changed between preparing a request and confirming it.
function dump(id) {
  const s = get("SELECT s.*, p.level AS p_level, p.code AS p_code FROM students s LEFT JOIN programs p ON p.id = s.program_id WHERE s.id = ?", id);
  if (!s) return null;
  const out = { student: Object.fromEntries(STUDENT_COLUMNS.map((c) => [c, s[c]])) };
  out.student.program = s.p_code ? { level: s.p_level, code: s.p_code } : null;
  for (const [name, def] of Object.entries(CHILDREN)) {
    out[name] = all(`SELECT ${def.columns.join(", ")} FROM ${def.table} WHERE student_id = ? ORDER BY id`, id).map((row) => ({ ...row }));
  }
  return out;
}
const stampOf = (record) => (record ? createHash("sha1").update(JSON.stringify(record)).digest("hex").slice(0, 20) : "none");

// Whether a table exists (the review notes may be removed from the schema one day).
const hasTable = (name) => Boolean(get("SELECT 1 AS x FROM sqlite_schema WHERE type = 'table' AND name = ?", name));

// What else points at a student: needed only to bring a deleted student back.
const links = (id) => ({
  rows: all("SELECT file, sheet, row_number FROM source_rows WHERE student_id = ? ORDER BY id", id).map((r) => ({ ...r })),
  review: hasTable("review_items")
    ? all(
        `SELECT r.kind, r.detail, r.resolved, sr.file, sr.sheet, sr.row_number FROM review_items r
         LEFT JOIN source_rows sr ON sr.id = r.source_row_id WHERE r.student_id = ? ORDER BY r.id`,
        id
      ).map((r) => ({ ...r }))
    : [],
});

// Puts the named parts of a record back as they were.
function restore(id, before, sections) {
  if (sections.includes("student")) {
    run(
      `UPDATE students SET ${STUDENT_COLUMNS.map((c) => `${c} = ?`).join(", ")}, program_id = ? WHERE id = ?`,
      ...STUDENT_COLUMNS.map((c) => before.student[c] ?? null),
      programId(before.student.program),
      id
    );
  }
  for (const [name, def] of Object.entries(CHILDREN)) {
    if (!sections.includes(name)) continue;
    run(`DELETE FROM ${def.table} WHERE student_id = ?`, id);
    for (const row of before[name] || []) {
      run(`INSERT INTO ${def.table} (student_id, ${def.columns.join(", ")}) VALUES (?, ${def.columns.map(() => "?").join(", ")})`, id, ...def.columns.map((c) => row[c] ?? null));
    }
  }
}

// Brings a deleted student back, with the spreadsheet rows that belonged to them.
function recreate(usn, before) {
  const id = Number(run("INSERT INTO students (usn, full_name, status) VALUES (?, ?, ?)", usn, before.student.full_name, before.student.status).lastInsertRowid);
  restore(id, before, ALL_SECTIONS);
  for (const r of before.links?.rows || []) {
    run("UPDATE source_rows SET student_id = ? WHERE student_id IS NULL AND file = ? AND sheet = ? AND row_number = ?", id, r.file, r.sheet, r.row_number);
  }
  for (const r of hasTable("review_items") ? before.links?.review || [] : []) {
    run(
      `INSERT INTO review_items (kind, student_id, source_row_id, detail, resolved)
       VALUES (?, ?, (SELECT id FROM source_rows WHERE file = ? AND sheet = ? AND row_number = ? LIMIT 1), ?, ?)`,
      r.kind, id, r.file, r.sheet, r.row_number, r.detail, r.resolved
    );
  }
  return id;
}

// One student as the app shows them, line by line. Two of these (before and after a trial run)
// are compared to list exactly what a request changes, including what follows from it: the
// school that goes with a new program, the old phone number moving to "Other phones".
function factSheet(id) {
  const s = get("SELECT s.*, p.name AS program, p.level, p.school FROM students s LEFT JOIN programs p ON p.id = s.program_id WHERE s.id = ?", id);
  if (!s) return [];
  const rows = [];
  const put = (key, label, value) => rows.push({ key, label, value: value === null || value === undefined || value === "" ? null : String(value) });

  put("name", "Name", s.full_name);
  put("status", "Status", STATUS_LABEL[s.status]);
  put("gender", "Gender", s.gender);
  put("dob", "Date of birth", s.date_of_birth);
  put("program", "Program", s.program && `${s.program} (${s.level})`);
  put("school", "School", s.school);
  put("specialization", "Specialization", s.specialization);
  put("admission_year", "Joined (year)", s.admission_year);
  put("expected", "Expected completion", s.expected_completion_year);

  const contacts = all("SELECT type, value, is_primary FROM contacts WHERE student_id = ? ORDER BY is_primary DESC, id", id);
  for (const type of Object.keys(CONTACT_LABEL)) {
    const mine = contacts.filter((c) => c.type === type);
    put(type, CONTACT_LABEL[type], mine.find((c) => c.is_primary)?.value);
    put(`${type}_other`, CONTACT_MANY[type], mine.filter((c) => !c.is_primary).map((c) => c.value).join(", "));
  }

  const graduations = all("SELECT * FROM graduations WHERE student_id = ? ORDER BY graduation_year DESC", id);
  const g = graduations[0];
  put("graduation_year", "Graduation year", g?.graduation_year);
  put("degree", "Degree awarded", g?.degree);
  put("major", "Major", g?.major);
  put("minor", "Minor", g?.minor);
  put("cgpa", "CGPA", g?.cgpa);
  put("rank_award", "Rank / award", g?.rank_award);
  put("early_exit", "Early exit", g?.early_exit ? "Yes" : null);
  put("graduation_other", "Earlier graduation years", graduations.slice(1).map((x) => x.graduation_year).join(", "));

  const profiles = all("SELECT status, url, is_preferred FROM linkedin_profiles WHERE student_id = ?", id);
  const shown = profiles.find((p) => p.is_preferred);
  put("linkedin", "LinkedIn", shown?.url);
  put("linkedin_status", "LinkedIn status", shown ? LINKEDIN_LABEL[shown.status] : profiles.some((p) => p.status === "review") ? "Needs review" : profiles.length ? "Searched, not found" : "Never searched");

  const jobs = all("SELECT company, role FROM employment WHERE student_id = ? ORDER BY id", id);
  put("company", "Company", jobs[0]?.company);
  put("role", "Role", jobs[0]?.role);
  put("jobs_other", "Other jobs on record", jobs.slice(1).map((j) => j.company).join(", "));
  return rows;
}

function difference(before, after) {
  const was = new Map(before.map((r) => [r.key, r.value]));
  const is = new Map(after.map((r) => [r.key, r.value]));
  return (after.length ? after : before)
    .map(({ key, label }) => ({ key, label, before: was.get(key) ?? null, after: is.get(key) ?? null }))
    .filter((line) => line.before !== line.after);
}

// ---------------------------------------------------------------- the list page's copy of a student

// student_summary is what the Alumni data page reads. summary.sql rebuilds all of it; here the
// same statement is used for a single student, so one change does not rebuild 4,500 rows.
let summaryOne = null;
try {
  const sql = readFileSync(path.join(__dirname, "summary.sql"), "utf8");
  const insert = sql.slice(sql.indexOf("INSERT INTO student_summary")).trim().replace(/;\s*$/, "");
  summaryOne = db.prepare(`${insert}\nWHERE s.id = ?`);
} catch (err) {
  log.warn("summary.sql could not be used for one student at a time; the whole list is rebuilt after each change instead", { reason: err.message });
}
function refreshSummary(id) {
  run("DELETE FROM student_summary WHERE student_id = ?", id);
  summaryOne.run(id); // adds nothing when the student no longer exists
}

// The numbers on the tiles of the Alumni data page (the same query as /api/stats).
const NUMBER_LABEL = { students: "Students", graduated: "Graduated", current: "Current", unknown: "Status unknown", linkedin: "LinkedIn found", employer: "Employer known" };
const headline = () =>
  get(
    `SELECT COUNT(*) AS students, COALESCE(SUM(status = 'graduated'), 0) AS graduated, COALESCE(SUM(status = 'current'), 0) AS current,
            COALESCE(SUM(status = 'unknown'), 0) AS unknown, COALESCE(SUM(linkedin_url IS NOT NULL), 0) AS linkedin,
            COALESCE(SUM(company IS NOT NULL), 0) AS employer
     FROM student_summary`
  );

// Where else a changed line shows up, in words.
const PLACES = [
  [["status"], "the Graduated, Current and Status unknown tiles, and the Status filter"],
  [["program", "school"], "the School, Program and Level filters"],
  [["gender"], "the Gender filter"],
  [["admission_year"], "the Joined (year) filter"],
  [["graduation_year"], "the Graduation year filter"],
  [["early_exit"], "the Early exit filter"],
  [["phone", "personal_email", "college_email", "alumni_email"], "the Missing phone, Missing email and Alumni email filters"],
  [["linkedin", "linkedin_status"], "the LinkedIn found tile and the LinkedIn filters"],
  [["company"], "the Employer known tile and the Employer filter"],
  [["cgpa"], "CGPA rankings and averages in chat answers"],
];

// ---------------------------------------------------------------- the operations

// Which part of a record an operation touches (what "undo" has to put back).
const SECTION = {
  student: "student", program: "student",
  contact_main: "contacts", contact_add: "contacts", contact_remove: "contacts",
  grad_year: "graduations", grad_field: "graduations", grad_remove: "graduations",
  linkedin_set: "linkedin", linkedin_remove: "linkedin",
  job_company: "employment", job_role: "employment", job_remove: "employment",
};
const sectionsOf = (ops) => [...new Set(ops.map((op) => SECTION[op.k]).filter(Boolean))];
// Order within one request: a graduation record before its details, a job before its role.
const OP_ORDER = ["create", "student", "program", "contact_remove", "contact_main", "contact_add", "grad_remove", "grad_year", "grad_field", "linkedin_remove", "linkedin_set", "job_remove", "job_company", "job_role", "delete"];

// Every change the app can make to the data is one of these. Each one can be run again on a
// record that already has it without doing harm, which is what putting changes back after an
// import relies on. Returns the student's row number (null once deleted).
function runOp(id, usn, op) {
  switch (op.k) {
    case "create":
      if (byUsn(usn)) fail(`${usn} is already in the data.`);
      return Number(run("INSERT INTO students (usn, full_name, status) VALUES (?, ?, 'unknown')", usn, op.name).lastInsertRowid);
    case "delete":
      run("DELETE FROM students WHERE id = ?", id); // contacts, graduations, links and jobs go with it; spreadsheet rows stay, detached
      return null;
    case "student":
      if (!STUDENT_COLUMNS.includes(op.column)) fail("That detail cannot be changed.");
      run(`UPDATE students SET ${op.column} = ? WHERE id = ?`, op.value, id);
      // the name in parts came from separate spreadsheet columns and no longer matches
      if (op.column === "full_name") run("UPDATE students SET first_name = NULL, middle_name = NULL, last_name = NULL WHERE id = ?", id);
      return id;
    case "program": {
      const program = op.ref ? programId(op.ref) : null;
      if (op.ref && !program) fail(`The program ${op.ref.level} ${op.ref.code} is no longer in the list of programs.`);
      run("UPDATE students SET program_id = ? WHERE id = ?", program, id);
      return id;
    }
    case "contact_main":
      run("UPDATE contacts SET is_primary = 0 WHERE student_id = ? AND type = ? AND value <> ?", id, op.type, op.value);
      run(
        `INSERT INTO contacts (student_id, type, value, is_primary, source_file) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT (student_id, type, value) DO UPDATE SET is_primary = 1`,
        id, op.type, op.value, SOURCE
      );
      return id;
    case "contact_add": {
      const hasMain = get("SELECT 1 AS x FROM contacts WHERE student_id = ? AND type = ? AND is_primary = 1", id, op.type);
      run(
        `INSERT INTO contacts (student_id, type, value, is_primary, source_file) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (student_id, type, value) DO NOTHING`,
        id, op.type, op.value, hasMain ? 0 : 1, SOURCE
      );
      return id;
    }
    case "contact_remove": {
      const row = get("SELECT id, is_primary FROM contacts WHERE student_id = ? AND type = ? AND value = ?", id, op.type, op.value);
      if (!row) return id;
      run("DELETE FROM contacts WHERE id = ?", row.id);
      if (row.is_primary) {
        const next = get("SELECT id FROM contacts WHERE student_id = ? AND type = ? ORDER BY id LIMIT 1", id, op.type);
        if (next) run("UPDATE contacts SET is_primary = 1 WHERE id = ?", next.id); // the next one on record becomes the main one
      }
      return id;
    }
    case "grad_year": {
      const latest = latestGraduation(id);
      if (!latest) {
        run("INSERT INTO graduations (student_id, graduation_year, source_file) VALUES (?, ?, ?)", id, op.value, SOURCE);
      } else if (latest.graduation_year !== op.value) {
        if (get("SELECT 1 AS x FROM graduations WHERE student_id = ? AND graduation_year = ?", id, op.value)) fail(`There is already a graduation record for ${op.value}.`);
        run("UPDATE graduations SET graduation_year = ? WHERE id = ?", op.value, latest.id);
      }
      return id;
    }
    case "grad_field": {
      if (!GRADUATION_COLUMNS.includes(op.column)) fail("That detail cannot be changed.");
      const latest = latestGraduation(id);
      if (!latest) fail("There is no graduation record yet. Give the graduation year in the same message.");
      run(`UPDATE graduations SET ${op.column} = ? WHERE id = ?`, op.value, latest.id);
      return id;
    }
    case "grad_remove":
      run("DELETE FROM graduations WHERE student_id = ? AND graduation_year = ?", id, op.year);
      return id;
    case "linkedin_set": {
      const slug = linkedinSlug(op.url);
      const same = all("SELECT id, url FROM linkedin_profiles WHERE student_id = ? AND url IS NOT NULL ORDER BY id", id).find((p) => linkedinSlug(p.url) === slug);
      run("UPDATE linkedin_profiles SET is_preferred = 0 WHERE student_id = ?", id);
      if (same) {
        run("UPDATE linkedin_profiles SET is_preferred = 1, status = 'verified' WHERE id = ?", same.id); // a search already found this profile
      } else {
        run(
          `INSERT INTO linkedin_profiles (student_id, effort, status, url, note, is_preferred, source_file)
           VALUES (?, 'manual_list', 'verified', ?, 'Set by hand in admin mode', 1, ?)
           ON CONFLICT (student_id, effort) DO UPDATE SET status = 'verified', url = excluded.url, note = excluded.note, is_preferred = 1,
             source_file = excluded.source_file, source_sheet = NULL, search_pass = NULL, evidence = NULL, match_score = NULL, education_line = NULL`,
          id, op.url, SOURCE
        );
      }
      return id;
    }
    case "linkedin_remove":
      run("UPDATE linkedin_profiles SET is_preferred = 0 WHERE student_id = ?", id); // the search records stay; no link is shown
      return id;
    case "job_company": {
      const job = firstJob(id);
      if (job) run("UPDATE employment SET company = ? WHERE id = ?", op.value, job.id);
      else run("INSERT INTO employment (student_id, kind, company, source_file) VALUES (?, 'manual_list', ?, ?)", id, op.value, SOURCE);
      return id;
    }
    case "job_role": {
      const job = firstJob(id);
      if (!job) fail("There is no job on record yet. Give the company in the same message.");
      run("UPDATE employment SET role = ? WHERE id = ?", op.value, job.id);
      return id;
    }
    case "job_remove": {
      const job = get("SELECT id FROM employment WHERE student_id = ? AND company = ? ORDER BY id LIMIT 1", id, op.company);
      if (job) run("DELETE FROM employment WHERE id = ?", job.id);
      return id;
    }
    default:
      fail("This kind of change is not known.");
  }
}
function runOps(id, usn, ops) {
  for (const op of ops) id = runOp(id, usn, op);
  return id;
}

// Takes one change back. Returns the student's row number (null when the student is removed again).
function undoChange(change) {
  const student = byUsn(change.usn);
  const before = change.before ? JSON.parse(change.before) : null;
  if (change.action === "insert") {
    if (student) run("DELETE FROM students WHERE id = ?", student.id);
    return null;
  }
  if (change.action === "delete") {
    if (student) fail(`${change.usn} is in the data again, so it cannot be brought back from the change log.`);
    return recreate(change.usn, before);
  }
  if (!student) fail(`${change.usn} is no longer in the data.`);
  restore(student.id, before, sectionsOf(JSON.parse(change.ops)));
  return student.id;
}

// ---------------------------------------------------------------- reading values

const BLANK = /^(none|nothing|blank|empty|null|nil|n\/?a|-+|not known|unknown)$/i;
const titleCase = (text) => text.toLowerCase().replace(/(^|[\s.'-])([a-z])/g, (m, lead, letter) => lead + letter.toUpperCase());
const thisYear = () => new Date().getFullYear();
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// Each reader returns { value } (null clears the detail), with an optional warning, or { error }.
const READ = {
  name(raw) {
    const text = raw.replace(/\s+/g, " ").trim();
    if (text.length < 2 || text.length > 120 || /[0-9@]/.test(text) || !/[a-z]/i.test(text)) return { error: `“${raw}” does not look like a name.` };
    return { value: text === text.toLowerCase() || text === text.toUpperCase() ? titleCase(text) : text };
  },
  gender(raw) {
    if (/^(m|male|man|boy)$/i.test(raw)) return { value: "Male" };
    if (/^(f|female|woman|girl)$/i.test(raw)) return { value: "Female" };
    return { error: `Gender is recorded as Male or Female; “${raw}” is neither. Say “remove gender” to leave it empty.` };
  },
  status(raw) {
    if (/^(graduated?|alumn(i|us|a)|pass(ed)?[\s-]?out)$/i.test(raw)) return { value: "graduated" };
    if (/^(current|current student|studying|still studying|enrolled|student)$/i.test(raw)) return { value: "current" };
    if (/^(unknown|not known)$/i.test(raw)) return { value: "unknown" };
    return { error: `Status is one of Graduated, Current or Unknown; “${raw}” is none of them.` };
  },
  date(raw) {
    const text = raw.trim();
    let y, m, d, x;
    if ((x = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/))) [y, m, d] = [x[1], x[2], x[3]];
    else if ((x = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/))) [d, m, y] = [x[1], x[2], x[3]]; // day first, as dates are written in India
    else if ((x = text.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]{3,9})\.?,?[\s-]+(\d{4})$/i))) [d, m, y] = [x[1], MONTHS.indexOf(x[2].slice(0, 3).toLowerCase()) + 1, x[3]];
    else if ((x = text.match(/^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i))) [d, m, y] = [x[2], MONTHS.indexOf(x[1].slice(0, 3).toLowerCase()) + 1, x[3]];
    [y, m, d] = [Number(y), Number(m), Number(d)];
    const date = new Date(Date.UTC(y, m - 1, d));
    if (!y || !m || !d || date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
      return { error: `“${raw}” is not a date I can read. Write it day first, like 14-03-2003, or as 14 March 2003.` };
    }
    if (y < 1950 || y > thisYear() - 14) return { error: `A date of birth in ${y} cannot be right.` };
    return { value: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` };
  },
  year: (from, ahead) => (raw) => {
    const y = /^\d{4}$/.test(raw.trim()) ? Number(raw) : null;
    if (!y) return { error: `“${raw}” is not a year. Write it with four digits, like 2025.` };
    if (y < from || y > thisYear() + ahead) return { error: `${y} is outside the years that make sense here (${from} to ${thisYear() + ahead}).` };
    return { value: y };
  },
  text: (max) => (raw) => {
    const text = raw.replace(/\s+/g, " ").trim();
    if (text.length > max) return { error: `That is too long (${text.length} characters; at most ${max}).` };
    return { value: text };
  },
  phone(raw) {
    if (/[a-z]/i.test(raw)) return { error: `“${raw}” is not a phone number.` };
    let digits = raw.replace(/\D/g, "");
    if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2); // the same clean-up as the import
    if (digits.length === 11 && digits[0] === "0" && "6789".includes(digits[1])) digits = digits.slice(1);
    if (digits.length < 8 || digits.length > 12) return { error: `“${raw}” is not a phone number (it has ${digits.length} digits).` };
    return { value: digits, warning: digits.length === 10 ? null : `${digits} has ${digits.length} digits. Indian mobile numbers have 10.` };
  },
  email: (type) => (raw) => {
    const email = raw.trim().toLowerCase();
    if (!/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) return { error: `“${raw}” is not an email address.` };
    const university = email.endsWith("rvu.edu.in");
    const warning =
      type !== "personal_email" && !university
        ? `${email} is not an rvu.edu.in address, although it is being saved as the ${CONTACT_LABEL[type].toLowerCase()}.`
        : type === "personal_email" && university
          ? `${email} is an rvu.edu.in address, although it is being saved as the personal email.`
          : null;
    return { value: email, warning };
  },
  cgpa(raw) {
    const n = /^\d{1,2}(\.\d+)?$/.test(raw.trim()) ? Number(raw) : NaN;
    if (!(n > 0 && n <= 10)) return { error: `A CGPA is a number above 0 and up to 10; “${raw}” is not.` };
    return { value: Math.round(n * 100) / 100 };
  },
  yesNo(raw) {
    if (/^(yes|y|true|1)$/i.test(raw)) return { value: 1 };
    if (/^(no|n|false|0)$/i.test(raw)) return { value: 0 };
    return { error: `Answer yes or no; “${raw}” is neither.` };
  },
  linkedin(raw) {
    const found = raw.trim().match(/linkedin\.com\/(in|pub)\/([^/?#\s]+)/i);
    if (!found) return { error: `“${raw}” is not a LinkedIn profile address. It should look like https://www.linkedin.com/in/name-123.` };
    return { value: `https://www.linkedin.com/${found[1].toLowerCase()}/${found[2]}` };
  },
  program(raw) {
    const list = programs();
    const key = (text) => String(text).toLowerCase().replace(/[^a-z0-9]/g, "");
    const wanted = key(raw);
    const pick = (matches) => (matches.length === 1 ? { value: { level: matches[0].level, code: matches[0].code }, label: `${matches[0].name} (${matches[0].level})` } : null);
    const choices = (matches) => matches.map((p) => `${p.name}: say “program ${p.level} ${p.code}”`).join("; ");
    const byCode = list.filter((p) => key(`${p.level}${p.code}`) === wanted);
    const byName = list.filter((p) => key(p.name) === wanted);
    const bare = list.filter((p) => key(p.code) === wanted);
    const partly = wanted.length >= 3 ? list.filter((p) => key(p.name).includes(wanted)) : [];
    for (const matches of [byCode, byName, bare, partly]) {
      if (pick(matches)) return pick(matches);
      if (matches.length > 1) return { error: `More than one program fits “${raw}”. ${choices(matches)}.` };
    }
    return { error: `No program is called “${raw}”. Say “list programs” to see them all.` };
  },
};

// The details that can be changed. "kind" says how (see plan below).
const FIELDS = {
  name: { label: "Name", kind: "student", column: "full_name", needed: true, read: READ.name },
  gender: { label: "Gender", kind: "student", column: "gender", read: READ.gender },
  dob: { label: "Date of birth", kind: "student", column: "date_of_birth", read: READ.date },
  specialization: { label: "Specialization", kind: "student", column: "specialization", read: READ.text(120) },
  admission_year: { label: "Joined (year)", kind: "student", column: "admission_year", read: READ.year(2015, 1) },
  expected: { label: "Expected completion", kind: "student", column: "expected_completion_year", read: READ.year(2015, 8) },
  status: { label: "Status", kind: "student", column: "status", needed: true, read: READ.status },
  program: { label: "Program", kind: "program", read: READ.program },
  phone: { label: "Phone", kind: "contact", read: READ.phone },
  personal_email: { label: "Personal email", kind: "contact", read: READ.email("personal_email") },
  college_email: { label: "College email", kind: "contact", read: READ.email("college_email") },
  alumni_email: { label: "Alumni email", kind: "contact", read: READ.email("alumni_email") },
  graduation_year: { label: "Graduation year", kind: "grad_year", read: READ.year(2015, 1) },
  graduation: { label: "Graduation record", kind: "grad_year", read: READ.year(2015, 1) },
  degree: { label: "Degree awarded", kind: "grad", column: "degree", read: READ.text(160) },
  major: { label: "Major", kind: "grad", column: "major", read: READ.text(160) },
  minor: { label: "Minor", kind: "grad", column: "minor", read: READ.text(160) },
  cgpa: { label: "CGPA", kind: "grad", column: "cgpa", read: READ.cgpa },
  rank_award: { label: "Rank / award", kind: "grad", column: "rank_award", read: READ.text(160) },
  early_exit: { label: "Early exit", kind: "grad", column: "early_exit", read: READ.yesNo },
  linkedin: { label: "LinkedIn", kind: "linkedin", read: READ.linkedin },
  company: { label: "Company", kind: "company", read: READ.text(160) },
  role: { label: "Role", kind: "role", read: READ.text(160) },
};

// How each detail may be called in a message. Tried in this order at the start of a phrase.
const FIELD_WORDS = [
  ["personal_email", "(?:personal|private|own)\\s+(?:e-?mail|mail)(?:\\s+(?:id|address))?"],
  ["college_email", "(?:college|university|rvu|official|student)\\s+(?:e-?mail|mail)(?:\\s+(?:id|address))?"],
  ["alumni_email", "alumni\\s+(?:e-?mail|mail)(?:\\s+(?:id|address))?"],
  ["personal_email", "(?:e-?mail|mail)(?:\\s+(?:id|address))?"],
  ["phone", "(?:(?:phone|mobile|cell|contact|whats\\s?app)(?:\\s+(?:number|no\\.?))?|number)"],
  ["dob", "(?:date\\s+of\\s+birth|d\\.?o\\.?b\\.?|birth\\s?date|birthday)"],
  ["expected", "expected(?:\\s+year\\s+of)?\\s+(?:completion|graduation|passing)(?:\\s+year)?"],
  ["graduation_year", "(?:(?:graduation|graduating|graduated|pass(?:ed)?[\\s-]?out|passing)\\s+(?:year|batch)|year\\s+of\\s+(?:graduation|passing))"],
  ["admission_year", "(?:(?:admission|joining|joined|intake|entry)(?:\\s+(?:year|batch))?|year\\s+of\\s+(?:joining|admission))"],
  ["graduation", "graduation(?:\\s+(?:record|details?|entry))?"],
  ["cgpa", "(?:cgpa|gpa)"],
  ["early_exit", "early\\s+exit"],
  ["rank_award", "(?:rank(?:\\s*/\\s*award)?|award|medal)"],
  ["degree", "degree(?:\\s+awarded)?"],
  ["major", "major"],
  ["minor", "minor"],
  ["specialization", "(?:speciali[sz]ation|stream|branch)"],
  ["program", "(?:program(?:me)?|course)"],
  ["linkedin", "linked\\s?in(?:\\s+(?:url|link|profile|id|address))?"],
  ["company", "(?:company|employer|organi[sz]ation|work\\s?place)"],
  ["role", "(?:role|designation|job\\s+title|position)"],
  ["status", "status"],
  ["gender", "(?:gender|sex)"],
  ["name", "(?:full\\s?name|name)"],
].map(([key, words]) => ({ key, start: new RegExp(`^${words}(?![a-z])`, "i"), anywhere: new RegExp(`\\b${words}(?![a-z])`, "i") }));

const fieldAtStart = (text) => {
  for (const f of FIELD_WORDS) {
    const m = text.match(f.start);
    if (m) return { key: f.key, length: m[0].length };
  }
  return null;
};

// ---------------------------------------------------------------- working out the operations for one student

// Turns what was asked ("phone, set, 98…") into operations for this student, checking each value
// and what the student has now. `student` is null for a student about to be added.
function plan(student, asks) {
  const ops = [];
  const warnings = [];
  const id = student?.id ?? null;
  const who = student ? student.full_name : "The new student";
  const setsField = (key) => asks.some((a) => a.field === key && a.mode !== "remove");

  for (const ask of asks) {
    const spec = FIELDS[ask.field];
    const type = ask.field; // for contacts, the field name is the contact type
    let value = null;
    let label = null;
    const wantsBlank = ask.mode === "remove" || (BLANK.test(ask.raw) && ask.field !== "status" && spec.kind !== "contact");

    if (!wantsBlank || (spec.kind === "contact" && ask.raw)) {
      if (!ask.raw) fail(`What should the ${spec.label.toLowerCase()} be? For example: “set ${spec.label.toLowerCase()} of ${student?.usn ?? "1RVU22CSE001"} to …”.`);
      const read = spec.read(ask.raw);
      if (read.error) fail(read.error);
      if (read.warning) warnings.push(read.warning);
      ({ value } = read);
      label = read.label ?? null;
    }

    if (spec.kind === "student") {
      if (wantsBlank && spec.needed) fail(`A student always has a ${spec.label.toLowerCase()}. It can be changed, not removed.`);
      ops.push({ k: "student", column: spec.column, value: wantsBlank ? null : value });
    } else if (spec.kind === "program") {
      ops.push({ k: "program", ref: wantsBlank ? null : value, label });
    } else if (spec.kind === "contact") {
      const have = id ? all("SELECT value, is_primary FROM contacts WHERE student_id = ? AND type = ? ORDER BY is_primary DESC, id", id, type) : [];
      if (ask.mode === "remove") {
        if (!have.length) fail(`${who} has no ${CONTACT_LABEL[type].toLowerCase()} on record.`);
        if (value === null && have.length > 1) fail(`${who} has ${have.length} ${CONTACT_LABEL[type].toLowerCase()}s on record: ${have.map((c) => c.value).join(", ")}. Say which one to remove.`);
        const target = value ?? have[0].value;
        if (!have.some((c) => c.value === target)) fail(`${who} has no ${CONTACT_LABEL[type].toLowerCase()} ${target} on record.`);
        ops.push({ k: "contact_remove", type, value: target });
      } else if (ask.mode === "add" && have.length) {
        ops.push({ k: "contact_add", type, value });
      } else {
        ops.push({ k: "contact_main", type, value });
      }
    } else if (spec.kind === "grad_year") {
      const latest = id ? latestGraduation(id) : null;
      if (wantsBlank) {
        if (!latest) fail(`${who} has no graduation record.`);
        ops.push({ k: "grad_remove", year: latest.graduation_year });
      } else {
        ops.push({ k: "grad_year", value });
      }
    } else if (spec.kind === "grad") {
      if (!(id && latestGraduation(id)) && !setsField("graduation_year") && !setsField("graduation")) {
        fail(`${who} has no graduation record yet, so there is nowhere to keep the ${spec.label.toLowerCase()}. Give the graduation year in the same message, for example: “set graduation year to 2026 and ${spec.label.toLowerCase()} to …”.`);
      }
      // early exit is yes or no in the table, so "remove" means no
      ops.push({ k: "grad_field", column: spec.column, value: wantsBlank ? (spec.column === "early_exit" ? 0 : null) : value });
    } else if (spec.kind === "linkedin") {
      if (wantsBlank) {
        if (!(id && get("SELECT 1 AS x FROM linkedin_profiles WHERE student_id = ? AND is_preferred = 1", id))) fail(`No LinkedIn link is shown for ${who}.`);
        ops.push({ k: "linkedin_remove" });
      } else {
        ops.push({ k: "linkedin_set", url: value });
      }
    } else if (spec.kind === "company") {
      const job = id ? firstJob(id) : null;
      if (wantsBlank) {
        if (!job) fail(`${who} has no job on record.`);
        ops.push({ k: "job_remove", company: job.company });
      } else {
        ops.push({ k: "job_company", value });
        if (job?.role && !asks.some((a) => a.field === "role")) warnings.push(`The role stays “${job.role}”. Change it in the same message if it belongs to the old company.`);
      }
    } else if (spec.kind === "role") {
      if (!(id && firstJob(id)) && !setsField("company")) fail(`${who} has no job on record yet. Give the company in the same message, for example: “set company to … and role to …”.`);
      ops.push({ k: "job_role", value: wantsBlank ? null : value });
    }
  }
  ops.sort((a, b) => OP_ORDER.indexOf(a.k) - OP_ORDER.indexOf(b.k));
  return { ops, warnings };
}

// ---------------------------------------------------------------- trying a request out

// Runs each student's steps inside a transaction that is always rolled back, and reports what
// changed: the lines of each record and the numbers on the dashboard tiles. Nothing is kept.
// `students` are { usn, name, steps }. A step is { ops } (operations to run, see runOp) or
// { change } (a change to take back). One student can have several steps: going back to an
// earlier version may take two changes off and put a third one on again.
function tryOut(students) {
  const numbersBefore = headline();
  let numbersAfter = numbersBefore;
  const results = [];
  db.exec("BEGIN");
  try {
    for (const s of students) {
      const startId = byUsn(s.usn)?.id ?? null;
      const before = startId ? factSheet(startId) : [];
      const touched = new Set([startId]);
      let error = null;
      db.exec("SAVEPOINT one_student");
      try {
        for (const step of s.steps) {
          const id = byUsn(s.usn)?.id ?? null; // looked up each time: a step can delete or bring back the student
          touched.add(step.change ? undoChange(step.change) : runOps(id, s.usn, step.ops));
        }
        db.exec("RELEASE one_student");
      } catch (err) {
        db.exec("ROLLBACK TO one_student");
        db.exec("RELEASE one_student");
        if (!(err instanceof AdminError)) log.error("a change could not be tried out", { steps: s.steps.map((step) => (step.change ? "undo" : step.ops.map((op) => op.k).join("+"))).join(",") }, err);
        error = err instanceof AdminError ? err.message : "This change could not be worked out.";
      }
      const endId = byUsn(s.usn)?.id ?? null;
      const after = endId ? factSheet(endId) : [];
      if (!error && summaryOne) for (const one of touched) if (one) refreshSummary(one);
      results.push({ ...s, id: startId, name: s.name ?? after.find((line) => line.key === "name")?.value ?? null, lines: error ? [] : difference(before, after), error });
    }
    if (!summaryOne) db.exec(readFileSync(path.join(__dirname, "summary.sql"), "utf8"));
    numbersAfter = headline();
  } finally {
    db.exec("ROLLBACK");
  }
  const numbers = Object.keys(NUMBER_LABEL)
    .filter((key) => numbersBefore[key] !== numbersAfter[key])
    .map((key) => ({ label: NUMBER_LABEL[key], before: numbersBefore[key], after: numbersAfter[key] }));
  return { results, numbers };
}

// ---------------------------------------------------------------- requests

const VERB = { update: "CHANGE", insert: "ADD", delete: "DELETE", undo: "UNDO", restore: "RESTORE" };
const many = (n, one, plural = `${one}s`) => `${n.toLocaleString("en-IN")} ${n === 1 ? one : plural}`;

// Builds a request from what was asked, tries it out, and stores it. Returns its number, or
// fails with a message when there is nothing to do.
function createRequest(chatId, action, asked, { understood = [], scope = null, warnings = [], title = null, confirm = null } = {}) {
  const { results, numbers } = tryOut(asked);
  const failed = results.filter((r) => r.error);
  if (results.length === 1 && failed.length) fail(failed[0].error);
  // going back to a version is all or nothing: a record that cannot be put back would leave the data between two versions
  if (action === "restore" && failed.length) fail(`This cannot be done: ${failed[0].name || failed[0].usn} cannot be put back (${failed[0].error}) Nothing was changed.`);
  // Taking a change back counts even when no line of the record moves: the change still has to be marked as undone.
  const reversal = action === "undo" || action === "restore";
  const unchanged = reversal ? [] : results.filter((r) => !r.error && !r.lines.length);
  const students = results.filter((r) => !r.error && (reversal || r.lines.length));
  if (!students.length) {
    if (failed.length) fail(`This cannot be done for any of the ${results.length} students. The first reason: ${failed[0].error}`);
    fail(results.length === 1 ? `Nothing to change: ${results[0].name || results[0].usn} already has exactly that.` : `Nothing to change: all ${results.length} students already have exactly that.`);
  }

  const changedKeys = new Set(students.flatMap((s) => s.lines.map((line) => line.key)));
  const notes = [...warnings];
  const graduatedNoYear = students.filter((s) => s.lines.some((l) => l.key === "status" && l.after === STATUS_LABEL.graduated) && !s.lines.some((l) => l.key === "graduation_year") && s.id && !latestGraduation(s.id));
  if (graduatedNoYear.length && action === "update") {
    notes.push(`${students.length === 1 ? "This student has" : `${graduatedNoYear.length} of these students have`} no graduation year on record. Marking as Graduated does not add one: say “set graduation year of … to …” as well if you know it.`);
  }
  const yearNotGraduated = students.filter((s) => s.lines.some((l) => l.key === "graduation_year" && l.after) && !s.lines.some((l) => l.key === "status") && s.id && get("SELECT status FROM students WHERE id = ?", s.id)?.status !== "graduated");
  if (yearNotGraduated.length && action === "update") {
    notes.push(`A graduation year is being set, but the status ${students.length === 1 ? "stays as it is" : `of ${yearNotGraduated.length} of these students stays as it is`}. Say “… and status to graduated” if they have graduated.`);
  }
  if (action === "delete") {
    const attached = students.reduce((sum, s) => sum + get("SELECT COUNT(*) AS n FROM source_rows WHERE student_id = ?", s.id).n, 0);
    notes.push("The whole record goes: details, contacts, graduation, LinkedIn records and jobs. It can be brought back from the change log with “undo”.");
    if (attached) notes.push(`${many(attached, "spreadsheet row")} read for ${students.length === 1 ? "this student" : "these students"} stay stored, no longer attached to anyone.`);
    notes.push("If the spreadsheets still list this USN, an import would add the student again. Admin mode remembers the deletion and removes the record again after every import, until you undo it.");
  }
  if (action === "insert") notes.push("No spreadsheet has this student. Admin mode keeps the record and adds it again after every import, unless the spreadsheets list the USN by then.");
  if (action === "update") notes.push("This stays in force after a re-import of the spreadsheets, even if they say something else, until you undo it.");
  notes.push(`If confirmed, this becomes version ${currentVersion() + 1} of the data. Every earlier version can be brought back.`);

  const verb = VERB[action];
  const steps = students.reduce((sum, s) => sum + s.steps.length, 0);
  const payload = {
    title:
      title ??
      (action === "insert" ? "Add a student" : action === "delete" ? `Delete ${many(students.length, "student")}` : action === "undo" ? `Undo ${many(steps, "change")}` : `Change ${many(students.length, "student")}`),
    understood,
    scope,
    students: students.map((s) => ({
      usn: s.usn,
      name: s.name,
      lines: s.lines.map(({ label, before, after }) => ({ label, before, after })),
      steps: s.steps.map((step) => (step.change ? { changeId: step.change.id } : { ops: step.ops, redoOf: step.redoOf ?? null })),
      stamp: stampOf(s.id ? dump(s.id) : null),
    })),
    left_out: [
      ...unchanged.map((s) => ({ usn: s.usn, name: s.name, why: "Already has exactly that" })),
      ...failed.map((s) => ({ usn: s.usn, name: s.name, why: s.error })),
    ],
    numbers,
    places: PLACES.filter(([keys]) => keys.some((key) => changedKeys.has(key))).map(([, text]) => text),
    notes,
    confirm: confirm ?? (students.length === 1 ? `${verb} ${students[0].usn}` : `${verb} ${students.length} STUDENTS`),
  };

  // one open request per chat: an older one that was never confirmed is closed
  if (chatId) run("UPDATE admin_proposals SET status = 'cancelled', note = 'Replaced by a newer request', closed_at = ? WHERE chat_id = ? AND status IN ('pending', 'reviewed')", now(), chatId);
  const id = Number(run("INSERT INTO admin_proposals (chat_id, action, payload, status, created_at) VALUES (?, ?, ?, 'pending', ?)", chatId ?? null, action, JSON.stringify(payload), now()).lastInsertRowid);
  log.info("request prepared", { request: id, action, students: students.length, left_out: payload.left_out.length, numbers_moved: numbers.length });
  return id;
}

function requestRow(id) {
  const row = Number.isInteger(id) ? get("SELECT * FROM admin_proposals WHERE id = ?", id) : undefined;
  if (!row) return null;
  // a request left unconfirmed for too long is void
  if (["pending", "reviewed"].includes(row.status) && Date.now() - new Date(row.created_at).getTime() > REQUEST_MINUTES * 60000) {
    run("UPDATE admin_proposals SET status = 'expired', closed_at = ? WHERE id = ?", now(), id);
    return get("SELECT * FROM admin_proposals WHERE id = ?", id);
  }
  return row;
}

// What the page is told about a request (the operations themselves stay here).
export function describeRequest(id) {
  const row = requestRow(Number(id));
  if (!row) return null;
  const payload = JSON.parse(row.payload);
  const changes = row.status === "applied" ? all("SELECT id, usn, state FROM admin_changes WHERE proposal_id = ? ORDER BY id", row.id) : [];
  return {
    id: row.id,
    action: row.action,
    status: row.status,
    note: row.note,
    version: row.version ?? null, // set once it is written: the version of the data it produced
    title: payload.title,
    understood: payload.understood,
    scope: payload.scope,
    students: payload.students.map(({ usn, name, lines }) => ({ usn, name, lines })),
    left_out: payload.left_out,
    numbers: payload.numbers,
    places: payload.places,
    notes: payload.notes,
    confirm: payload.confirm,
    created_at: row.created_at,
    expires_at: new Date(new Date(row.created_at).getTime() + REQUEST_MINUTES * 60000).toISOString(),
    closed_at: row.closed_at,
    backup: row.backup,
    changes: changes.map((c) => ({ id: c.id, usn: c.usn, state: c.state })),
  };
}

// ---------------------------------------------------------------- versions, backups and the journal
//
// Every request that is written produces the next version of the data: 1, 2, 3 and so on.
// Version 0 is the data as the import gave it. Three things keep the track:
//
//   - admin_changes (in the database): every change with the values from before. This is what
//     undo, redo and "restore version N" work from.
//   - full copies of the database in data/backups: before the first change of each day, before
//     every deletion, before every change to more than one student and before every restore.
//   - data/admin-journal.jsonl: one line per version, written outside the database, so the
//     record of what was done survives even if the database file is lost or replaced.

const currentVersion = () => get("SELECT MAX(version) AS v FROM admin_proposals").v ?? 0;

const localStamp = () => {
  const d = new Date();
  const two = (n) => String(n).padStart(2, "0");
  return { day: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`, time: `${two(d.getHours())}${two(d.getMinutes())}`, seconds: two(d.getSeconds()) };
};
const backupFolder = () => {
  const folder = path.join(path.dirname(DB_PATH), "backups");
  mkdirSync(folder, { recursive: true });
  return folder;
};
const journalFile = () => path.join(path.dirname(DB_PATH), "admin-journal.jsonl");

// Writes a full, consistent copy of the database (it can be made while the app is in use).
function writeBackup(label) {
  const folder = backupFolder();
  const { day, time, seconds } = localStamp();
  let name = `alumni_${day}_${time}_${label}.db`;
  if (existsSync(path.join(folder, name))) name = `alumni_${day}_${time}${seconds}_${label}.db`;
  const started = Date.now();
  db.exec(`VACUUM INTO '${path.join(folder, name).replace(/'/g, "''")}'`);
  log.info("backup written", { file: name, ms: Date.now() - started });
  return name;
}

// The backup that covers a version about to be written. A new copy is made before the first
// change of the day and before anything larger than a change to one student. Otherwise the
// newest copy of today stands, and the journal says what was done since.
function backupBefore(version, action, students) {
  const { day } = localStamp();
  const today = readdirSync(backupFolder())
    .filter((name) => name.startsWith(`alumni_${day}_`) && /_(before-version-\d+|before-admin-changes|manual-at-version-\d+)\.db$/.test(name))
    .sort();
  const wanted = !today.length || action === "delete" || action === "restore" || students > 1;
  return wanted ? writeBackup(`before-version-${version}`) : today.at(-1);
}

function listBackups() {
  const folder = backupFolder();
  return readdirSync(folder)
    .filter((name) => name.endsWith(".db"))
    .map((name) => {
      const info = statSync(path.join(folder, name));
      return { name, bytes: info.size, made_at: info.mtime.toISOString(), by_admin_mode: /_(before-version-\d+|before-admin-changes|manual-at-version-\d+)\.db$/.test(name) };
    })
    .sort((a, b) => b.made_at.localeCompare(a.made_at));
}

// ---------------------------------------------------------------- the two confirmations

const sayable = (text) => String(text ?? "").replace(/\s+/g, " ").trim().toUpperCase();

function review(id, checked) {
  const row = requestRow(id);
  if (!row) fail("That request is not on record.");
  if (row.status !== "pending") fail(row.status === "reviewed" ? "This request was already checked. Type the confirmation words to apply it." : `This request is ${row.status}. Ask again in the chat.`);
  if (checked !== true) fail("Tick the box to say that you have checked every line.");
  run("UPDATE admin_proposals SET status = 'reviewed', reviewed_at = ? WHERE id = ?", now(), id);
  log.info("request checked (confirmation 1 of 2)", { request: id });
}

function cancel(id) {
  const row = requestRow(id);
  if (!row) fail("That request is not on record.");
  if (!["pending", "reviewed"].includes(row.status)) fail(`This request is already ${row.status}.`);
  run("UPDATE admin_proposals SET status = 'cancelled', closed_at = ? WHERE id = ?", now(), id);
  log.info("request cancelled", { request: id });
}

const actionOf = (ops) => (ops.some((op) => op.k === "create") ? "insert" : ops.some((op) => op.k === "delete") ? "delete" : "update");

function apply(id, typed) {
  const row = requestRow(id);
  if (!row) fail("That request is not on record.");
  if (row.status === "pending") fail("Check every line and tick the box first.");
  if (row.status !== "reviewed") fail(`This request is ${row.status}. Ask again in the chat.`);
  const payload = JSON.parse(row.payload);
  if (sayable(typed) !== sayable(payload.confirm)) fail(`To confirm, type exactly: ${payload.confirm}`);

  const version = currentVersion() + 1;
  const backup = backupBefore(version, row.action, payload.students.length);
  const at = now();
  const touched = new Set();
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of payload.students) {
      // The record must still be exactly what was shown for review.
      const start = byUsn(item.usn);
      if (stampOf(start ? dump(start.id) : null) !== item.stamp) {
        fail(`${item.name || item.usn} was changed after this request was prepared, so what you checked is no longer what would happen. Nothing was changed. Ask again to see the current values.`);
      }
      for (const step of item.steps) {
        const student = byUsn(item.usn); // looked up each time: a step can delete or bring back the student
        let newId;
        if (step.changeId) {
          const change = get("SELECT * FROM admin_changes WHERE id = ?", step.changeId);
          if (!change || change.state !== "active") fail(`Change ${step.changeId} is no longer in force. Nothing was changed.`);
          if (newerChange(change)) fail(`A newer change to ${item.usn} has to be undone first. Nothing was changed.`);
          newId = undoChange(change);
          run("UPDATE admin_changes SET state = 'undone', state_note = ?, state_at = ?, undone_by = ? WHERE id = ?", `Undone in version ${version}`, at, id, change.id);
        } else {
          const kind = actionOf(step.ops);
          const before = student ? dump(student.id) : null;
          if (before && kind === "delete") before.links = links(student.id);
          newId = runOps(student?.id ?? null, item.usn, step.ops);
          const again = step.redoOf ? get("SELECT summary FROM admin_changes WHERE id = ?", step.redoOf) : null;
          run(
            "INSERT INTO admin_changes (proposal_id, chat_id, usn, student_name, action, ops, summary, before, applied_at, redo_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            id, row.chat_id, item.usn, item.name, kind, JSON.stringify(step.ops),
            again ? `Done again: ${again.summary.replace(/^Done again: /, "")}` : kind === "delete" ? "Whole record deleted" : kind === "insert" ? "Student added" : item.lines.map((l) => `${l.label}: ${l.before ?? "–"} → ${l.after ?? "–"}`).join("; "),
            before ? JSON.stringify(before) : null, at, step.redoOf ?? null
          );
        }
        for (const one of [student?.id, newId]) if (one) touched.add(one);
      }
    }
    if (summaryOne) for (const one of touched) refreshSummary(one);
    run("UPDATE admin_proposals SET status = 'applied', version = ?, backup = ?, closed_at = ? WHERE id = ?", version, backup, at, id);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    if (err instanceof AdminError) run("UPDATE admin_proposals SET status = 'cancelled', note = ?, closed_at = ? WHERE id = ?", err.message, now(), id);
    throw err;
  }
  if (!summaryOne) rebuildSummary();
  notify();
  // The same record once more, outside the database. A failure here must not undo what was written.
  try {
    const changes = all("SELECT id, usn, action, state FROM admin_changes WHERE proposal_id = ? ORDER BY id", id);
    appendFileSync(
      journalFile(),
      `${JSON.stringify({ version, at, request: id, chat: row.chat_id, action: row.action, title: payload.title, understood: payload.understood, backup, changes, students: payload.students.map(({ usn, name, lines, steps }) => ({ usn, name, lines, steps })) })}\n`
    );
  } catch (err) {
    log.error("the journal file could not be written; the change itself is saved and is in the change log", { version }, err);
  }
  log.info("request applied (confirmation 2 of 2)", { request: id, action: row.action, version, students: payload.students.length, backup });
}

// ---------------------------------------------------------------- the change log: undo, redo, going back to a version

const newerChange = (change) => get("SELECT id FROM admin_changes WHERE usn = ? AND state = 'active' AND id > ? ORDER BY id DESC LIMIT 1", change.usn, change.id);
// A change that was undone and later done again is a new row that points at the first one.
const rootOf = (change) => change.redo_of ?? change.id;
const inForceAgain = (root) => Boolean(get("SELECT 1 AS x FROM admin_changes WHERE state = 'active' AND COALESCE(redo_of, id) = ?", root));

function changeLog(limit = 50, usn = null) {
  return all(
    `SELECT c.id, c.proposal_id, p.version, c.usn, c.student_name, c.action, c.summary, c.state, c.state_note, c.applied_at, c.state_at, c.redo_of
     FROM admin_changes c LEFT JOIN admin_proposals p ON p.id = c.proposal_id
     WHERE ? IS NULL OR c.usn = ? ORDER BY c.id DESC LIMIT ?`,
    usn, usn, limit
  ).map((c) => ({
    ...c,
    can_undo: c.state === "active" && !newerChange(c),
    can_redo: c.state === "undone" && !inForceAgain(rootOf(c)),
  }));
}

// A request that takes the given changes back.
function undoRequest(chatId, ids) {
  const changes = [];
  for (const id of ids) {
    const change = get("SELECT * FROM admin_changes WHERE id = ?", id);
    if (!change) fail(`There is no change number ${id}. Say “change log” to see the numbers.`);
    if (change.state !== "active") fail(`Change ${id} is not in force any more (${change.state}${change.state_note ? `: ${change.state_note}` : ""}).`);
    const newer = newerChange(change);
    if (newer && !ids.includes(newer.id)) fail(`Change ${id} is not the newest change to ${change.usn}. Undo change ${newer.id} first, so that nothing done later is lost.`);
    changes.push(change);
  }
  // per student, the newest first, so that two changes to one student come off in the right order
  const byStudent = new Map();
  for (const change of changes.sort((a, b) => b.id - a.id)) byStudent.set(change.usn, [...(byStudent.get(change.usn) || []), change]);
  const students = [...byStudent].map(([usn, list]) => ({ usn, name: list[0].student_name, steps: list.map((change) => ({ change })) }));
  return createRequest(chatId, "undo", students, { understood: ids.map((id) => `Change ${id}`), warnings: ["Undoing puts the record back to what it was before that change. The change stays in the change log, marked as undone."] });
}

// A request that does an undone change again, exactly as it was asked the first time.
function redoRequest(chatId, id) {
  const change = get("SELECT * FROM admin_changes WHERE id = ?", id);
  if (!change) fail(`There is no change number ${id}. Say “change log” to see the numbers.`);
  if (change.state === "active") fail(`Change ${id} is in force: there is nothing to do again.`);
  if (change.state !== "undone") fail(`Change ${id} cannot be done again (${change.state_note || change.state}).`);
  if (inForceAgain(rootOf(change))) fail(`Change ${id} has already been done again and is in force.`);
  return createRequest(chatId, change.action, [{ usn: change.usn, name: change.student_name, steps: [{ ops: JSON.parse(change.ops), redoOf: rootOf(change) }] }], {
    understood: [`Do change ${id} again`],
    warnings: [`This repeats change ${id} (${change.summary}) on the record as it is now.`],
  });
}

// A request that brings the data back to how it was right after version `target` (0 = as imported).
// For each student it takes off, newest first, every change made since that should not be there,
// and then does again whatever was in force at that version and has been undone since. Going back
// is written as a new version, so the versions in between stay in the history.
function restoreRequest(chatId, target) {
  const current = currentVersion();
  if (!Number.isInteger(target) || target < 0 || target > current) fail(current ? `There is no version ${target}. The versions run from 0 (the data as imported) to ${current}. Say “versions” to see them.` : "No change has been made in admin mode yet, so there is no earlier version to go back to.");
  if (target === current) fail(`The data is already at version ${current}. Nothing to change.`);
  const rows = all(
    `SELECT c.*, p.version AS v, u.version AS uv FROM admin_changes c
     JOIN admin_proposals p ON p.id = c.proposal_id LEFT JOIN admin_proposals u ON u.id = c.undone_by ORDER BY c.id`
  );
  const byId = new Map(rows.map((c) => [c.id, c]));
  // in force right after the target version: made by then, and not taken back until later (if ever)
  const inForceThen = (c) => c.v <= target && (c.state === "active" || (c.state === "undone" && (c.uv ?? Infinity) > target));
  const wanted = new Set(rows.filter(inForceThen).map(rootOf));

  const students = [];
  for (const usn of new Set(rows.map((c) => c.usn))) {
    const mine = rows.filter((c) => c.usn === usn);
    const active = mine.filter((c) => c.state === "active");
    const firstExtra = active.findIndex((c) => !wanted.has(rootOf(c)));
    // everything from the first change that should not be there comes off (a change can only be
    // taken back when nothing newer stands on top of it), and what should stay goes on again
    const off = firstExtra < 0 ? [] : active.slice(firstExtra).reverse();
    const staying = new Set((firstExtra < 0 ? active : active.slice(0, firstExtra)).map(rootOf));
    const again = [...new Set(mine.map(rootOf))].filter((root) => wanted.has(root) && !staying.has(root)).sort((a, b) => a - b);
    if (!off.length && !again.length) continue;
    students.push({
      usn,
      name: mine.at(-1).student_name,
      steps: [...off.map((change) => ({ change })), ...again.map((root) => ({ ops: JSON.parse(byId.get(root).ops), redoOf: root }))],
    });
  }
  if (!students.length) fail(`Nothing to change: the data already matches version ${target}.`);
  return createRequest(chatId, "restore", students, {
    title: `Go back to version ${target}`,
    confirm: `RESTORE VERSION ${target}`,
    understood: [target === 0 ? "Version 0: the data as imported, with no admin change" : `The data as it was right after version ${target}`],
    scope: `${many(current - target, "version")} (${target + 1}${current - target > 1 ? ` to ${current}` : ""}) ${current - target > 1 ? "are" : "is"} taken back, for ${many(students.length, "student")}`,
    warnings: [
      `Versions ${target + 1} to ${current} stay in the history. Going back is itself written as a new version, so you can return to version ${current} afterwards with “restore version ${current}”.`,
      "Only what was changed in admin mode is put back. Data that came in through an import since then is not touched.",
    ],
  });
}

// The versions, newest first.
function versions(limit = 200) {
  return all("SELECT id, version, action, payload, closed_at, backup FROM admin_proposals WHERE version IS NOT NULL ORDER BY version DESC LIMIT ?", limit).map((row) => {
    const payload = JSON.parse(row.payload);
    const only = payload.students.length === 1 ? payload.students[0] : null;
    const lines = only ? only.lines.map((l) => `${l.label}: ${l.before ?? "–"} → ${l.after ?? "–"}`).join("; ") : "";
    return {
      version: row.version,
      request: row.id,
      action: row.action,
      title: payload.title,
      students: payload.students.length,
      what: only ? `${only.name || "(no name)"} (${only.usn})${row.action === "delete" ? ": whole record deleted" : lines ? `: ${lines.length > 200 ? `${lines.slice(0, 199)}…` : lines}` : ""}` : payload.understood.join("; "),
      applied_at: row.closed_at,
      backup: row.backup,
    };
  });
}

// ---------------------------------------------------------------- putting changes back after an import

// The import rebuilds every table, which removes what admin mode changed. When import_marker is
// empty an import has just run: every change still in force is applied again, oldest first, and
// what the fresh data said is kept as the new "before" (so that undo goes back to the spreadsheets).
function replayAfterImport() {
  if (get("SELECT 1 AS x FROM import_marker")) return;
  const active = all("SELECT * FROM admin_changes WHERE state = 'active' ORDER BY id");
  const counts = { put_back: 0, student_missing: 0, superseded: 0, failed: 0 };
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const change of active) {
      const ops = JSON.parse(change.ops);
      const student = byUsn(change.usn);
      db.exec("SAVEPOINT one_change");
      try {
        if (change.action === "insert" && student) {
          // the spreadsheets list this student now: their version stands
          run("UPDATE admin_changes SET state = 'superseded', state_note = 'The spreadsheets list this student now', state_at = ? WHERE id = ?", now(), change.id);
          counts.superseded++;
        } else if (change.action !== "insert" && !student) {
          counts.student_missing++; // stays in force, in case the student comes back
        } else {
          const before = student ? dump(student.id) : null;
          if (before && change.action === "delete") before.links = links(student.id);
          runOps(student?.id ?? null, change.usn, ops);
          run("UPDATE admin_changes SET before = ? WHERE id = ?", before ? JSON.stringify(before) : null, change.id);
          counts.put_back++;
        }
        db.exec("RELEASE one_change");
      } catch (err) {
        db.exec("ROLLBACK TO one_change");
        db.exec("RELEASE one_change");
        counts.failed++;
        log.error("an admin change could not be put back after the import", { change: change.id, action: change.action }, err);
      }
    }
    run("INSERT INTO import_marker (id, replayed_at) VALUES (1, ?)", now());
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  if (active.length) {
    rebuildSummary();
    notify();
    log.info("admin changes put back on top of the imported data", counts);
  }
}

// Another program changed the database (the import does): check whether it was an import.
let seenVersion = null;
let lastProblem = "";
function afterOutsideChange() {
  const version = get("PRAGMA data_version").data_version;
  if (version === seenVersion) return;
  try {
    replayAfterImport();
    seenVersion = version;
    lastProblem = "";
  } catch (err) {
    // tried again on the next request (the import may still be writing)
    if (lastProblem !== err.message) log.error("admin changes could not be put back yet", {}, err);
    lastProblem = err.message;
  }
}
afterOutsideChange();

// ---------------------------------------------------------------- the rules, as shown to the person

export const RULES = {
  can: [
    "Correct a student's details: name, gender, date of birth, program, specialization, joining year, expected completion year, and status (Graduated, Current or Unknown).",
    "Contact details: phone, personal email, college email and alumni email. Set the main one, add another, or remove one.",
    "Graduation: the graduation year, degree awarded, major, minor, CGPA, rank or award and early exit. Or remove the graduation record.",
    "LinkedIn: set the link (it becomes the verified link that is shown) or take it off.",
    "Work: the company and role of the main job. Or remove that job.",
    "Add a student who is not in the data. The USN and the name are needed; everything else is optional.",
    "Delete a student's whole record.",
    "Make the same change for several students at once: list their USNs, attach a file that lists them, or search first and then say “mark them as …”.",
  ],
  cannot: [
    "A USN cannot be changed. It is what ties a student to the spreadsheets. If one is wrong, delete the record and add it again under the right USN.",
    "The stored copy of the spreadsheet rows is never edited or deleted. It is the record of what the files said.",
    "The list of schools and programs cannot be changed here.",
    "Passwords, parents' emails and certificate numbers are not stored at all, so they cannot be added.",
    "Nothing runs as free-form SQL. Every change is one of the kinds listed above.",
    `One request changes at most ${MAX_UPDATE} students, or deletes at most ${MAX_DELETE}. Students are added one at a time.`,
    "An admin chat cannot be turned back into a normal chat, and there are no temporary admin chats: every request stays on record.",
  ],
  steps: [
    "You describe the change in the chat. Nothing is touched yet.",
    "The app shows every line that would change (now → after), which dashboard numbers move, and anything worth knowing first.",
    "Confirmation 1: you tick that you have checked every line.",
    "Confirmation 2: you type the confirmation words shown, such as CHANGE 1RVU22CSE001.",
    `Only then is it written. If the record changed in the meantime, or ${REQUEST_MINUTES} minutes have passed, the request is void and you ask again.`,
  ],
  dashboard: [
    "Yes. A change shows straight away on the Alumni data page: the number tiles, the filters and their counts, the student list, the student's own panel, search, chat answers and any file exported afterwards.",
    "Before you confirm, each request lists exactly which of the headline numbers move (for example Graduated 1,310 → 1,311) and which filters are affected.",
    "Answers already given in a chat, and files already exported, are not rewritten.",
  ],
  safety: [
    "Every change that is written becomes a numbered version of the data: 1, 2, 3 and so on. Version 0 is the data as the spreadsheets gave it. Say “versions” to list them, and “history of 1RVU22CSE001” for everything done to one student.",
    "Any version can be brought back. “restore version 5” takes back everything done after version 5, and does again anything that was undone after it. Going back is itself written as a new version, so nothing is ever erased from the history.",
    "Every change is in the change log with the values from before. Say “change log” to see it, “undo change 12” to take one back (the newest change to a student comes off first) and “redo change 12” to do it again. The log can be downloaded as a file from the Change log window.",
    "A full copy of the database is saved in backend/data/backups before the first change of each day, and before every deletion, every change to more than one student and every return to an earlier version. Say “backup now” to make one at any time, and “backups” to list them.",
    "Each version is also written as one line to backend/data/admin-journal.jsonl, outside the database, so the record of what was done survives even if the database file is lost.",
    "Changes survive a re-import of the spreadsheets: after every import they are put back on top of the fresh data, until you undo them.",
    "Deleting an admin chat does not undo the changes made in it, and does not remove them from the history.",
  ],
  examples: [
    "change phone of 1RVU22CSE001 to 9876543210",
    "set status of 1RVU22CSE001 to graduated and graduation year to 2026",
    "set company of 1RVU22CSE001 to Infosys and role to Analyst",
    "remove linkedin of 1RVU22CSE001",
    "add student 1RVU25CSE999 Asha Rao, phone 9876543210",
    "delete student 1RVU22CSE001",
    "change log",
    "undo change 3",
    "versions",
    "history of 1RVU22CSE001",
    "restore version 2",
    "backup now",
  ],
};

const rulesText = () =>
  [
    "### What can be changed",
    ...RULES.can.map((line) => `- ${line}`),
    "### What cannot be changed",
    ...RULES.cannot.map((line) => `- ${line}`),
    "### How a change goes through",
    ...RULES.steps.map((line, i) => `${i + 1}. ${line}`),
    "### Does it affect the dashboard?",
    ...RULES.dashboard.map((line) => `- ${line}`),
    "### What keeps it safe",
    ...RULES.safety.map((line) => `- ${line}`),
    "### How to say it",
    ...RULES.examples.map((line) => `- \`${line}\``),
  ].join("\n");

// ---------------------------------------------------------------- reading a message

const USN_SHAPE = /^[0-9]?R[VU][A-Z0-9]{6,12}$/i; // the same shape the import accepts
const looksLikeUsn = (token) => USN_SHAPE.test(token) && /\d/.test(token);
const LEAD = /^(?:(?:hey|hi|hello|ok|okay|now|then|also|and|please|pls|plz|kindly|admin)[\s,:]+|(?:can|could|would|will) you (?:please |pls )?|i (?:want|need|would like|wish) (?:you )?to |i'd like (?:you )?to |go ahead and |let'?s )+/i;
const STRONG = { set: /^(change|set|update|edit|modify|rename|replace|amend|alter|mark)\b/i, add: /^(add|insert|create|register|enrol|enroll)\b/i, remove: /^(delete|remove|erase)\b/i };
const WEAK = { set: /^(make|put|fix|correct|switch)\b/i, add: /^(new)\b/i, remove: /^(drop|clear|wipe)\b/i };
const GROUP = /\b(?:(?:of|for|to|from)\s+)?(?:all\s+(?:of\s+)?)?(?:(?:them|these|those|they)\b(?:\s+(?:\d+\s+)?(?:students?|alumni|records?|people))?|(?:the\s+)?(?:above|same)\s+(?:students?|alumni|records?|people|ones?)|all\s+\d+\s+(?:students?|alumni|records?)|(?:the\s+|all\s+)*(?:students?|alumni|usns?|people|ones?)\s+(?:in|from)\s+(?:the\s+|this\s+|that\s+|my\s+)?(?:attached\s+|uploaded\s+)?(?:file|sheet|list|attachment|excel|csv))/i;

// Whether a message is asking for data to be changed. Used in normal chats, which only read,
// to say where changes are made instead of answering something else.
export function looksLikeChange(text) {
  const body = String(text).replace(/\s+/g, " ").trim().replace(LEAD, "");
  const verb = [...Object.values(STRONG), ...Object.values(WEAK)].some((re) => re.test(body));
  return verb && (body.match(/[A-Za-z0-9]+/g) || []).some(looksLikeUsn);
}

function studentsNamed(text) {
  const tokens = (text.toLowerCase().match(/[a-z]+/g) || []).slice(0, 6);
  if (!tokens.length) return [];
  const found = all(`SELECT id, usn, full_name FROM students WHERE ${tokens.map(() => "full_name LIKE ?").join(" AND ")} ORDER BY full_name LIMIT 11`, ...tokens.map((t) => `%${t}%`));
  const exact = found.filter((s) => s.full_name.toLowerCase().replace(/\s+/g, " ") === tokens.join(" "));
  return exact.length ? exact : found;
}

// Program and joining year, as the import reads them from a USN.
function fromUsn(usn) {
  let m = usn.match(/^([123])RVU(\d\d)L?([A-Z]{3})(\d{3})$/);
  if (m) return { level: { 1: "UG", 2: "PG", 3: "PhD" }[m[1]], code: m[3], year: 2000 + Number(m[2]) };
  m = usn.match(/^([123])RU([ABE])(\d\d)([A-Z]{3})(\d{4})$/);
  if (m) return { level: { A: "UG", B: "PG", E: "Executive" }[m[2]], code: m[4], year: 2000 + Number(m[3]) };
  return null;
}

// Reads the parts of a message that say what to change: "phone to 98…, email to a@b.c".
// Returns the asks ({ field, mode, raw }) and whatever was not understood as one.
function readAsks(text, baseMode, held) {
  const back = (value) => value.replace(/\u0000(\d+)\u0000/g, (m, i) => held[Number(i)]);
  const tidy = (value) => {
    let out = value.trim();
    out = out.replace(/^from\s+.+?\s+to\s+/i, ""); // "from 98… to 97…": the new value is what counts
    for (let again = true; again; ) {
      const next = out.replace(/^(?:(?:to|as|is|be|should be|into|with)\b|[=:]|->|→)\s*/i, "");
      again = next !== out;
      out = next;
    }
    out = back(out.replace(/\s*\b(?:please|pls|plz|thanks|thank you)\b[\s.!]*$/i, "").replace(/[\s.!;,]+$/, "")).trim();
    return out.replace(/^["“”']+|["“”']+$/g, "").trim();
  };
  const parts = text.split(/\s*(,|;|&|\band\b|\balso\b|\bthen\b|\bplus\b)\s*/i);
  const asks = [];
  let loose = "";
  let current = null;
  for (let i = 0; i < parts.length; i += 2) {
    const separator = i ? parts[i - 1] : "";
    const phrase = parts[i].trim();
    if (!phrase) continue;
    // words in front of the detail: "the", "his", and a verb that may change what is meant
    let rest = phrase;
    let mode = baseMode;
    while (!fieldAtStart(rest)) { // "alumni email" is a detail: stop before taking "alumni" off it
      const m = rest.match(/^(?:(the|his|her|their|its|a|an|new|current|main|primary|students?|student's|alumni|alumnus|records?|entry|with|whose|having)|(set|change|update|edit|modify|correct|fix|make|mark|put|rename)|(add|insert)|(delete|remove|erase|drop|clear|wipe)|(another|other|additional|second|secondary|alternate|alternative|extra|one more))\s+/i);
      if (!m) break;
      if (m[2]) mode = "set";
      if (m[3] || m[5]) mode = "add";
      if (m[4]) mode = "remove";
      rest = rest.slice(m[0].length);
    }
    const field = fieldAtStart(rest);
    if (field) {
      current = { field: field.key, mode, raw: tidy(rest.slice(field.length)) };
      asks.push(current);
    } else if (current) {
      // not a new detail: the value went on past an "and" or a comma ("Ernst and Young")
      current.raw = `${current.raw}${/^\w/.test(separator) ? ` ${separator}` : separator} ${tidy(phrase)}`.trim();
    } else {
      loose = `${loose} ${phrase}`.trim();
    }
  }
  return { asks, loose: back(loose) };
}

const HOW_TO = "Say “rules” to see what can be changed and how to say it.";
const SEARCH_HINT = "If this was a question about the data, start it with “show” or “list”.";

// Reads one admin chat message. Returns null when it is not about changing data (the chat then
// treats it as a search or hands it to the model), otherwise { reply, requestId }.
function readMessage(text, { chatId, previous, usns: fileUsns = [] }) {
  const original = String(text).replace(/\s+/g, " ").trim().slice(0, 2000);
  let body = original.replace(LEAD, "");
  // "for 1RVU…, set phone to …" reads the same as "set phone to … for 1RVU…"
  const front = body.match(/^(?:for|on|in)\s+(?:the\s+)?(?:students?\s+|alumn\w*\s+)?(?:(?:with\s+)?usns?\s+)?([A-Za-z0-9]+)\s*[,:;-]?\s+(.*)$/i);
  if (front && looksLikeUsn(front[1])) body = `${front[2]} for ${front[1]}`;

  // ---- things to look up, not to change
  // versions, one student's history, backups
  const restoreTo = body.match(/^(?:restore|roll\s?back|go\s+back|revert|return|reset)(?:\s+(?:the\s+)?(?:data|database|everything))?(?:\s+to)?\s+version\s+#?(\d+)\b/i);
  if (restoreTo) return { requestId: restoreRequest(chatId, Number(restoreTo[1])) };
  const again = body.match(/^redo(?:\s+change)?\s+#?(\d+)\b/i);
  if (again) return { requestId: redoRequest(chatId, Number(again[1])) };
  const historyOf = body.match(/^(?:(?:show|see|view|give)\s+)?(?:me\s+)?(?:the\s+)?(?:change\s+|version\s+)?history\s+(?:of|for)\s+(.+?)[\s?.!]*$/i);
  if (historyOf) return { reply: historyText(historyOf[1]) };
  if (/^(?:(?:show|list|see|view)\s+)?(?:me\s+)?(?:the\s+|all\s+)?(?:data\s+)?versions?(?:\s+(?:history|list))?[\s?.!]*$/i.test(body) || /^(?:what|which)(?:'s|\s+is)?\s+(?:the\s+)?(?:current\s+|data\s+|latest\s+)*version\b/i.test(body)) {
    return { reply: versionsText() };
  }
  if (/^(?:(?:show|list|see|view)\s+)?(?:me\s+)?(?:the\s+|all\s+)?back\s?ups[\s?.!]*$/i.test(body)) return { reply: backupsText() };
  if (/^(?:(?:make|take|create|do)\s+)?(?:a\s+|one\s+)?back\s?up(?:\s+(?:of\s+)?(?:the\s+)?(?:data|database))?(?:\s+now)?[\s?.!]*$/i.test(body)) {
    const name = writeBackup(`manual-at-version-${currentVersion()}`);
    return { reply: `A full copy of the database was saved just now as \`${name}\`, in backend/data/backups. It holds the data at version ${currentVersion()}, with the whole change log. Nothing was changed.` };
  }
  if (/^(?:help|rules?|regulations?|admin (?:help|rules?)|what (?:can|can ?not|can't|cannot) (?:i|you|we|be) (?:change|modify|edit|do|delete|add)\w*|what are the rules)\b/i.test(body)) return { reply: rulesText() };
  if (/^(?:(?:show|view|open|list|see)\s+)?(?:me\s+)?(?:the\s+|my\s+|all\s+)?(?:admin\s+)?(?:change\s?log|changes|history|audit(?:\s+(?:log|trail))?|what (?:was|has been) changed)\b/i.test(body)) return { reply: logText() };
  if (/^(?:(?:show|list|see)\s+)?(?:me\s+)?(?:the\s+|all\s+)?programs?(?:\s+list)?[\s?.!]*$/i.test(body)) return { reply: programsText() };
  const undo = body.match(/^(?:undo|revert|roll\s?back|take back)\b(.*)$/i);
  if (undo) {
    const ids = [];
    const said = undo[1].replace(/(\d+)\s*(?:-|to|through)\s*(\d+)/g, (m, a, b) => {
      for (let n = Math.min(a, b); n <= Math.max(a, b) && ids.length < MAX_UPDATE; n++) ids.push(n);
      return " ";
    });
    for (const n of said.match(/\d+/g) || []) ids.push(Number(n));
    if (!ids.length) {
      // "undo", "undo that": the newest request applied from this chat, else the newest change of all
      const last = get("SELECT proposal_id FROM admin_changes WHERE state = 'active' AND chat_id = ? ORDER BY id DESC LIMIT 1", chatId ?? -1) || get("SELECT proposal_id FROM admin_changes WHERE state = 'active' ORDER BY id DESC LIMIT 1");
      if (!last) fail("There is no change in force to undo.");
      ids.push(...all("SELECT id FROM admin_changes WHERE proposal_id = ? AND state = 'active'", last.proposal_id).map((c) => c.id));
    }
    return { requestId: undoRequest(chatId, [...new Set(ids)]) };
  }

  // ---- is this a request to change something?
  const verbIn = (set) => Object.entries(set).find(([, re]) => re.test(body))?.[0] ?? null;
  const strong = verbIn(STRONG);
  const weak = strong ? null : verbIn(WEAK);
  const baseMode = strong || weak;
  if (!baseMode) return null;
  const verbWord = body.match(/^[a-z]+/i)[0].toLowerCase();
  const tokens = body.match(/[A-Za-z0-9]+/g) || [];
  const usnTokens = [...new Set(tokens.filter(looksLikeUsn).map((t) => t.toUpperCase()))];
  const groupWord = GROUP.test(body);
  const namesDetail = FIELD_WORDS.some((f) => f.anywhere.test(body));
  const namesStudent = /\b(students?|alumni|alumnus|alumna|records?)\b/i.test(body);
  if (weak && !usnTokens.length) return null; // "make a list of …", "fix this sentence"
  if (!usnTokens.length && !namesDetail && !groupWord && !(namesStudent && baseMode !== "set")) {
    // "delete asha rao" is a request only when that is somebody's name
    if (strong !== "remove" || !studentsNamed(body.replace(/^[a-z]+\s*/i, "")).length) return null;
  }
  if (verbWord === "new" && !/^new\s+(student|alumn|record|entry)/i.test(body)) return null;

  // ---- keep quoted text, addresses and links whole while the sentence is taken apart
  const held = [];
  const hold = (m) => `\u0000${held.push(m) - 1}\u0000`;
  body = body
    .replace(/"([^"]*)"|“([^”]*)”/g, (m, a, b) => hold(a ?? b))
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, hold)
    .replace(/(?:https?:\/\/|www\.)\S+|\b(?:[a-z]{2,3}\.)?linkedin\.com\/\S+/gi, hold);

  // ---- who: USNs written in the message
  const known = usnTokens.map((usn) => byUsn(usn)).filter(Boolean);
  const unknownUsns = usnTokens.filter((usn) => !byUsn(usn));
  for (const usn of usnTokens) {
    body = body.replace(new RegExp(`(?:\\b(?:of|for|from|on|to|in)\\s+)?(?:the\\s+)?(?:(?:students?|alumni|alumnus|records?)\\s+)?(?:with\\s+)?(?:usns?\\s*)?(?:no\\.?\\s*|number\\s*)?[:#]?\\s*\\b${usn}\\b(?:'s|’s)?`, "ig"), " \u0001 ");
  }
  body = body.replace(/\u0001(?:\s*(?:,|&|and)?\s*\u0001)*/g, " ").replace(/\s+/g, " ").trim();
  body = body.replace(/^[a-z]+\b\s*/i, "").replace(/^[\s,:;-]+/, ""); // the verb has done its job

  // ---- who: a group ("them", "the students in the file")
  let targets = known;
  let scope = null;
  if (!usnTokens.length && groupWord) {
    body = body.replace(GROUP, " ").replace(/\s+/g, " ").trim();
    const fromFile = fileUsns.length > 0;
    let usns = fileUsns;
    if (!fromFile) {
      if (!previous?.filters || !Object.keys(previous.filters).length) {
        fail("There is no earlier search in this chat to take the students from. Search first (for example “alumni of the School of Law who graduated in 2025”), then say “mark them as …”. Or list the USNs.");
      }
      const { page } = runSearch({ filters: structuredClone(previous.filters), show: {}, notes: [] }, { rows: 500 });
      const limit = baseMode === "remove" && !FIELD_WORDS.some((f) => f.anywhere.test(body)) ? MAX_DELETE : MAX_UPDATE;
      if (page.total > limit) fail(`Your last search has ${many(page.total, "student")}. One request ${limit === MAX_DELETE ? "deletes" : "changes"} at most ${limit}. Narrow the search first.`);
      usns = page.table.rows.map((row) => row[1]);
      scope = `The ${many(usns.length, "student")} from your last search: ${page.understood.join(", ")}`;
    } else {
      scope = `The ${many(fileUsns.length, "USN")} in the attached file`;
    }
    targets = usns.map((usn) => byUsn(String(usn).toUpperCase())).filter(Boolean);
    if (!targets.length) fail("None of those USNs is in the data.");
    if (fromFile && targets.length < fileUsns.length) scope += ` (${fileUsns.length - targets.length} of them are not in the data and are left out)`;
  }

  // ---- adding a student
  const adding = baseMode === "add" && (unknownUsns.length > 0 || (!usnTokens.length && !groupWord && /^(?:(?:a|an|the|one)\s+)?(?:new\s+)?(?:student|alumn\w*|record|entry)\b/i.test(body)));
  if (adding) {
    if (!unknownUsns.length) fail("Give the USN of the student to add. For example: “add student 1RVU25CSE999 Asha Rao, phone 9876543210”.");
    if (unknownUsns.length > 1 || known.length) fail("Students are added one at a time, each with its own USN and name.");
    const usn = unknownUsns[0];
    const { asks, loose } = readAsks(body, "set", held);
    const nameAsk = asks.find((a) => a.field === "name");
    const nameRaw = nameAsk?.raw || loose.replace(/\b(?:a|an|the|one|new|student|alumn\w*|record|entry|named|called|with|usn|name|is)\b/gi, " ").replace(/\s+/g, " ").trim();
    // an unknown USN with no name is far more often a typing mistake than a new student
    if (!nameRaw && !/\b(?:student|alumn\w*|record|entry)\b/i.test(original)) fail(`No student has the USN ${usn}. Check the spelling. If this is a new student, say “add student ${usn}” followed by the full name.`);
    if (!nameRaw) fail(`Give the name of the new student too. For example: “add student ${usn} Asha Rao”.`);
    const name = READ.name(nameRaw);
    if (name.error) fail(name.error);
    const others = asks.filter((a) => a !== nameAsk).map((a) => ({ ...a, mode: a.mode === "remove" ? "set" : a.mode }));
    const warnings = [];
    const read = fromUsn(usn);
    if (read && !others.some((a) => a.field === "program") && programId(read)) {
      const program = programs().find((p) => p.level === read.level && p.code === read.code);
      others.push({ field: "program", mode: "set", raw: `${read.level} ${read.code}` });
      warnings.push(`The program was read from the USN: ${program.name} (${program.level}). Say so if it is different.`);
    }
    if (read && !others.some((a) => a.field === "admission_year") && read.year >= 2015 && read.year <= thisYear() + 1) {
      others.push({ field: "admission_year", mode: "set", raw: String(read.year) });
      warnings.push(`The joining year was read from the USN: ${read.year}. Say so if it is different.`);
    }
    if (!others.some((a) => a.field === "status")) warnings.push("No status was given, so it will be Unknown. Add “status current” or “status graduated” to set it.");
    const planned = plan(null, others);
    return {
      requestId: createRequest(chatId, "insert", [{ usn, name: name.value, steps: [{ ops: [{ k: "create", name: name.value }, ...planned.ops] }] }], {
        understood: [`New student ${usn}`, `Name: ${name.value}`, ...others.map((a) => FIELDS[a.field].label)],
        warnings: [...warnings, ...planned.warnings],
      }),
    };
  }
  if (unknownUsns.length) {
    fail(`${unknownUsns.length === 1 ? `No student has the USN ${unknownUsns[0]}` : `No student has these USNs: ${unknownUsns.join(", ")}`}. Check the spelling. Nothing was changed.`);
  }

  // ---- who: a name ("phone of asha rao to …", "asha rao's phone")
  if (!targets.length) {
    const named = body.match(/\b(?:of|for)\s+(?:the\s+)?(?:student\s+|alumn\w*\s+)?(?:named\s+|called\s+)?([A-Za-z][A-Za-z .'’-]{1,60}?)\s*(?=\bto\b|\bas\b|\bfrom\b|=|:|,|;|$)/i) || body.match(/^(?:the\s+)?(?:student\s+)?([A-Za-z][A-Za-z .-]{1,60}?)(?:'s|’s)\s+/i);
    let nameText = named?.[1] ?? null;
    if (!nameText && baseMode === "remove" && !fieldAtStart(body.replace(/^(?:the|his|her|their)\s+/i, ""))) {
      nameText = body.replace(/\b(?:the|a|an|students?|alumn\w*|records?|entry|profile|data|details|of|for|named|called|completely|permanently|entirely|from|database|db|app|system|list|all|whole)\b/gi, " ").replace(/\s+/g, " ").trim();
    }
    if (!nameText) fail(`Which student? Give the USN, for example: “change phone of 1RVU22CSE001 to 9876543210”. ${SEARCH_HINT}`);
    const found = studentsNamed(nameText);
    if (!found.length) fail(`No student is called “${nameText}”. Give the USN instead. ${SEARCH_HINT}`);
    if (found.length > 10) fail(`More than 10 students match “${nameText}”. Give the USN instead.`);
    if (found.length > 1) fail(`${found.length} students match “${nameText}”: ${found.map((s) => `${s.full_name} (${s.usn})`).join("; ")}. Say it again with the USN of the one you mean.`);
    targets = found;
    if (named) body = body.replace(named[0], " ").replace(/\s+/g, " ").trim();
    else body = "";
  }

  // ---- what
  const { asks, loose } = readAsks(body, baseMode === "remove" ? "remove" : baseMode, held);
  if (!asks.length && baseMode !== "remove") {
    // no detail was named: "mark … as graduated", "rename … to …"
    const said = loose.replace(/^(?:(?:to|as|is|be|a|an|the)\s+)+/i, "").replace(/[\s.!]+$/, "");
    if (verbWord === "rename" && said) asks.push({ field: "name", mode: "set", raw: said });
    else if (/^early exit$/i.test(said)) asks.push({ field: "early_exit", mode: "set", raw: "yes" });
    else if (said && !READ.status(said).error) asks.push({ field: "status", mode: "set", raw: said });
    else if (baseMode === "add" && targets.length === 1) fail(`${targets[0].full_name} (${targets[0].usn}) is already in the data, so there is nothing to add. To change a detail, say for example “set phone of ${targets[0].usn} to 9876543210”.`);
    else fail(`What should change for ${targets.length === 1 ? `${targets[0].full_name} (${targets[0].usn})` : `these ${targets.length} students`}? For example: “set status of ${targets[0].usn} to graduated”. ${HOW_TO}`);
  }

  // ---- deleting whole records
  if (!asks.length) {
    if (targets.length > MAX_DELETE) fail(`One request deletes at most ${MAX_DELETE} students; this names ${targets.length}.`);
    return {
      requestId: createRequest(chatId, "delete", targets.map((s) => ({ usn: s.usn, name: s.full_name, steps: [{ ops: [{ k: "delete" }] }] })), { understood: ["Delete the whole record"], scope }),
    };
  }

  // ---- changing details
  if (targets.length > MAX_UPDATE) fail(`One request changes at most ${MAX_UPDATE} students; this names ${targets.length}.`);
  const seen = new Set();
  for (const ask of asks) {
    if (seen.has(`${ask.field}:${ask.mode}`)) fail(`The ${FIELDS[ask.field].label.toLowerCase()} is given twice. Say each detail once.`);
    seen.add(`${ask.field}:${ask.mode}`);
  }
  const items = [];
  const warnings = new Set();
  const problems = [];
  for (const student of targets) {
    try {
      const planned = plan(student, asks);
      planned.warnings.forEach((w) => warnings.add(w));
      items.push({ usn: student.usn, name: student.full_name, steps: [{ ops: planned.ops }] });
    } catch (err) {
      if (!(err instanceof AdminError) || targets.length === 1) throw err;
      problems.push(err.message);
    }
  }
  if (!items.length) fail(`This cannot be done for any of the ${targets.length} students. The first reason: ${problems[0]}`);
  if (problems.length) warnings.add(`${many(problems.length, "student")} left out because the change does not fit them. The first reason: ${problems[0]}`);
  const word = { set: "set", add: "add", remove: "remove" };
  return {
    requestId: createRequest(chatId, "update", items, {
      understood: asks.map((a) => `${FIELDS[a.field].label}: ${a.mode === "remove" && !a.raw ? "remove" : `${word[a.mode]} ${a.raw}`}`),
      scope,
      warnings: [...warnings],
    }),
  };
}

const STATE_TEXT = { active: "In force", undone: "Undone", superseded: "Replaced by the spreadsheets" };
const when = (iso) => new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const cell = (text) => String(text ?? "").replace(/\|/g, "/");

function logText() {
  const rows = changeLog(20);
  if (!rows.length) return "No change has been made in admin mode yet.";
  return [
    `The last ${many(rows.length, "change")}, newest first. The data is at version ${currentVersion()}. To take a change back, say “undo change” and its number; to go back to a whole earlier version, say “restore version” and its number.`,
    "",
    "| Change | Version | When | Student | What changed | State |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map((c) => `| ${c.id} | ${c.version ?? "–"} | ${when(c.applied_at)} | ${cell(c.student_name)} (${c.usn}) | ${cell(c.summary)} | ${STATE_TEXT[c.state] || c.state} |`),
  ].join("\n");
}

function versionsText() {
  const rows = versions(30);
  if (!rows.length) return "The data is at version 0: exactly as the spreadsheets gave it. No change has been made in admin mode yet. Every change that is written becomes the next version.";
  const kind = { update: "Change", insert: "Student added", delete: "Deletion", undo: "Undo", restore: "Went back" };
  return [
    `The data is at **version ${rows[0].version}**. Version 0 is the data as the spreadsheets gave it. To bring an earlier one back, say “restore version” and its number: that is prepared as a request, with the two confirmations, and becomes a new version itself.`,
    "",
    "| Version | When | Kind | What | Backup that covers it |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map((v) => `| ${v.version} | ${when(v.applied_at)} | ${kind[v.action] || v.action} | ${cell(v.students > 1 ? `${v.title}: ${v.what}` : v.what || v.title)} | ${cell(v.backup)} |`),
  ].join("\n");
}

// Everything admin mode did to one student, oldest first. Works for a deleted student too.
function historyText(who) {
  const text = String(who).trim();
  let usn = (text.match(/[A-Za-z0-9]+/g) || []).find(looksLikeUsn)?.toUpperCase() ?? null;
  if (!usn) {
    const found = studentsNamed(text);
    const logged = all("SELECT DISTINCT usn, student_name AS full_name FROM admin_changes WHERE student_name LIKE ? LIMIT 11", `%${text.replace(/[%_]/g, "")}%`);
    const people = [...new Map([...found, ...logged].map((s) => [s.usn, s])).values()];
    if (!people.length) fail(`No student is called “${text}”. Give the USN, for example “history of 1RVU22CSE001”.`);
    if (people.length > 1) fail(`${people.length > 10 ? "More than 10" : people.length} students match “${text}”${people.length > 10 ? "" : `: ${people.map((s) => `${s.full_name} (${s.usn})`).join("; ")}`}. Say it again with the USN.`);
    usn = people[0].usn;
  }
  const rows = changeLog(200, usn).reverse();
  const student = byUsn(usn);
  const name = student?.full_name ?? rows.at(-1)?.student_name ?? null;
  if (!rows.length) {
    if (!student) fail(`No student has the USN ${usn}, and admin mode has no record of one.`);
    return `No change has been made to ${name} (${usn}) in admin mode. Every detail is as the spreadsheets gave it.`;
  }
  return [
    `${many(rows.length, "change")} to **${cell(name)}** (${usn}) in admin mode, oldest first.${student ? "" : " This student is not in the data now."}`,
    "",
    "| Version | Change | When | What changed | State |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map((c) => `| ${c.version ?? "–"} | ${c.id} | ${when(c.applied_at)} | ${cell(c.summary)} | ${STATE_TEXT[c.state] || c.state}${c.state !== "active" && c.state_note ? ` (${cell(c.state_note)})` : ""} |`),
  ].join("\n");
}

function backupsText() {
  const rows = listBackups().slice(0, 25);
  if (!rows.length) return "There is no backup yet. One is made before the first change of each day; say “backup now” to make one at any time.";
  return [
    `${many(rows.length, "full copy", "full copies")} of the database in backend/data/backups, newest first. Say “backup now” to make another.`,
    "",
    "| File | Made | Size |",
    "| --- | --- | --- |",
    ...rows.map((b) => `| ${cell(b.name)} | ${when(b.made_at)} | ${(b.bytes / 1048576).toFixed(1)} MB |`),
    "",
    "To put a whole copy back: stop the app, copy the file over backend/data/alumni.db (and delete alumni.db-wal and alumni.db-shm next to it), then start the app. For going back a few changes, “restore version” is the safer way: it needs no file copying and is itself recorded.",
  ].join("\n");
}

function programsText() {
  return [
    "These are the programs a student can be put in. To set one, name it or give its level and code, for example “set program of 1RVU22CSE001 to UG CSE”.",
    "",
    "| Program | Level | Code | School |",
    "| --- | --- | --- | --- |",
    ...programs().map((p) => `| ${p.name} | ${p.level} | ${p.code} | ${p.school ?? "–"} |`),
  ].join("\n");
}

// What an admin chat answers to one message: null (not about changing data), or
// { reply, request } where request is the card to confirm, when there is one.
export function adminReply(text, context = {}) {
  afterOutsideChange();
  try {
    const read = readMessage(text, context);
    if (!read) return null;
    if (!read.requestId) return { reply: read.reply, request: null };
    const request = describeRequest(read.requestId);
    const what = request.action === "delete" ? "deletion" : request.action === "insert" ? "new record" : request.action === "undo" ? "undo" : request.action === "restore" ? "return to an earlier version" : "change";
    return {
      reply: `I have prepared this ${what} as request ${request.id}. **Nothing has been changed yet.** Check every line below, then confirm twice.`,
      request,
    };
  } catch (err) {
    if (err instanceof AdminError) return { reply: /Nothing (?:was changed|to change)/.test(err.message) ? err.message : `${err.message}\n\nNothing was changed.`, request: null };
    if (err.code === "ERR_SQLITE_ERROR" && /locked|busy/i.test(err.message)) return { reply: "The database is busy (an import may be running). Nothing was changed. Try again in a moment.", request: null };
    log.error("an admin message could not be handled", {}, err);
    return { reply: "Something went wrong while preparing this change. Nothing was changed. The details are in the app's log.", request: null };
  }
}

// ---------------------------------------------------------------- routes

export const adminRouter = express.Router();

// After an import, the changes are put back before any request reads the data.
adminRouter.use((req, res, next) => {
  afterOutsideChange();
  next();
});

adminRouter.get("/admin/rules", (req, res) => {
  res.json({ rules: RULES, limits: { update: MAX_UPDATE, delete: MAX_DELETE, minutes: REQUEST_MINUTES } });
});

adminRouter.get("/admin/changes", (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  res.json({ changes: changeLog(limit), total: get("SELECT COUNT(*) AS n FROM admin_changes").n, version: currentVersion() });
});

// The whole change log as a file that opens in Excel: a copy of the track to keep elsewhere.
adminRouter.get("/admin/changes.csv", (req, res) => {
  const csv = (value) => {
    if (value === null || value === undefined) return "";
    let text = String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`; // stops a spreadsheet treating the cell as a formula
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const rows = changeLog(100000).reverse();
  const head = ["Change", "Version", "Written at", "USN", "Student", "Kind", "What changed", "State", "State note", "State changed at", "Request"];
  const lines = [head.join(","), ...rows.map((c) => [c.id, c.version, c.applied_at, c.usn, c.student_name, c.action, c.summary, STATE_TEXT[c.state] || c.state, c.state_note, c.state_at, c.proposal_id].map(csv).join(","))];
  log.info("change log downloaded", { rows: rows.length });
  res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="alumni-admin-change-log-${localStamp().day}.csv"` });
  res.send(`﻿${lines.join("\r\n")}\r\n`); // the first character tells Excel the file is UTF-8
});

adminRouter.get("/admin/versions", (req, res) => {
  res.json({ current: currentVersion(), versions: versions(200) });
});

adminRouter.get("/admin/backups", (req, res) => {
  res.json({ folder: "backend/data/backups", journal: "backend/data/admin-journal.jsonl", version: currentVersion(), backups: listBackups() });
});

// "Back up now": a full copy of the database as it is. It changes nothing, so it needs no confirmation.
adminRouter.post("/admin/backups", (req, res) => {
  try {
    const name = writeBackup(`manual-at-version-${currentVersion()}`);
    res.json({ made: name, version: currentVersion(), backups: listBackups() });
  } catch (err) {
    log.error("backup could not be written", {}, err);
    res.status(500).json({ error: "The backup could not be written. The details are in the app's log." });
  }
});

adminRouter.get("/admin/requests/:id", (req, res) => {
  const request = describeRequest(Number(req.params.id));
  if (!request) return res.status(404).json({ error: "That request is not on record." });
  res.json({ request });
});

// Confirmation 1 (review), confirmation 2 (apply) and cancel. Each answers with the request as it now stands.
function step(action) {
  return (req, res) => {
    const id = Number(req.params.id);
    try {
      action(id, req.body || {});
      res.json({ request: describeRequest(id) });
    } catch (err) {
      if (err instanceof AdminError) return res.status(409).json({ error: err.message, request: describeRequest(id) });
      if (err.code === "ERR_SQLITE_ERROR" && /locked|busy/i.test(err.message)) {
        return res.status(503).json({ error: "The database is busy (an import may be running). Nothing was changed. Try again in a moment.", request: describeRequest(id) });
      }
      log.error("a request could not be handled", { request: id }, err);
      res.status(500).json({ error: "Something went wrong. Nothing was changed. The details are in the app's log.", request: describeRequest(id) });
    }
  };
}
adminRouter.post("/admin/requests/:id/review", step((id, body) => review(id, body.checked)));
adminRouter.post("/admin/requests/:id/apply", step((id, body) => apply(id, body.confirm)));
adminRouter.post("/admin/requests/:id/cancel", step((id) => cancel(id)));
