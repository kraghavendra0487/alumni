import express from "express";
import cors from "cors";
import compression from "compression";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import db, { DB_PATH } from "./db.js";
import { LOG_DIR, LOG_LEVEL, clean, createLogger, exitAfterLogs, safeUrl } from "./logger.js";
import { CHATS_DB_PATH, CHAT_CONTEXT, CHAT_MODEL, OLLAMA_URL, chatRouter, preloadModel } from "./chat.js";
import { resultsRouter } from "./results.js";
import { adminRouter, onDataChanged } from "./admin.js";

const log = createLogger("server");
const httpLog = createLogger("http");
const dbLog = createLogger("db");
const webLog = createLogger("web"); // lines sent by the page in the browser

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 5001;
const HOST = "127.0.0.1"; // this machine only: the database holds personal data

// One line per request: method, address, status, time taken and bytes sent.
let requestCount = 0;
app.use((req, res, next) => {
  const started = process.hrtime.bigint();
  const sentBefore = req.socket.bytesWritten;
  const url = safeUrl(req.originalUrl);
  req.id = ++requestCount;
  let logged = false;
  const done = (completed) => {
    if (logged) return;
    logged = true;
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const isApi = req.path.startsWith("/api/");
    const isChat = req.path.startsWith("/api/chat"); // answers and summaries take as long as the model needs
    let level = "info";
    if (req.path === "/api/logs" || (!isApi && req.path !== "/")) level = "debug"; // page files and log uploads
    if (!completed) level = isChat ? "info" : "warn";
    else if (res.statusCode >= 500) level = "error";
    else if (res.statusCode >= 400) level = "warn";
    else if (ms > 1000 && !isChat) level = "warn";
    httpLog.at(level, `${req.method} ${url}`, {
      status: completed ? res.statusCode : "closed-early",
      ms: ms.toFixed(1),
      bytes: req.socket.bytesWritten - sentBefore,
      slow: completed && ms > 1000 && !isChat ? "yes" : undefined,
      id: req.id,
    });
  };
  res.on("finish", () => done(true));
  res.on("close", () => done(res.writableFinished));
  next();
});

app.use(compression());
app.use(cors({ origin: ["http://localhost:3001", "http://127.0.0.1:3001"] }));
app.use(express.json({ limit: "12mb" })); // a chat message can carry a picture

// ---------------------------------------------------------------- helpers

// Compile each SQL statement once and reuse it.
const statements = new Map();
function prepare(sql) {
  let stmt = statements.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    statements.set(sql, stmt);
  }
  return stmt;
}
const all = (sql, ...params) => prepare(sql).all(...params);
const get = (sql, ...params) => prepare(sql).get(...params);

// Remember answers that only change when the data changes (e.g. after an import).
const cache = new Map();
function cached(key, compute) {
  const version = get("PRAGMA data_version").data_version;
  const hit = cache.get(key);
  if (hit && hit.version === version) return hit.value;
  const value = compute();
  if (cache.size > 500) cache.clear();
  cache.set(key, { version, value });
  return value;
}

function pageParams(query, defaultLimit = 25) {
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || defaultLimit, 1), 100);
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  return { limit, page, offset: (page - 1) * limit };
}

const counts = (column, where = "") =>
  all(
    `SELECT ${column} AS value, COUNT(*) AS n FROM student_summary
     WHERE ${column} IS NOT NULL ${where} GROUP BY ${column} ORDER BY ${column}`
  );

// ---------------------------------------------------------------- API

// Student data is personal: never let the browser keep API answers on disk.
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// Admin mode: the requests that change student records, their two confirmations, the change log
// and the rules (see admin.js). Mounted here, first, because it puts its changes
// back after a re-import before any other request reads the data. The answers remembered above
// only notice changes made by another program, so they are dropped after every admin change.
onDataChanged(() => cache.clear());
app.use("/api", adminRouter);

app.get("/api/health", (req, res) => {
  try {
    const { count } = get("SELECT COUNT(*) AS count FROM students");
    res.json({
      status: "ok",
      message: "Backend is connected!",
      database: { connected: true, file: "backend/data/alumni.db", students: count },
      time: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ status: "error", message: "Database not reachable", database: { connected: false } });
  }
});

// Headline numbers
app.get("/api/stats", (req, res) => {
  res.json(
    cached("stats", () => {
      const row = get(
        `SELECT COUNT(*) AS students,
                SUM(status = 'graduated') AS graduated,
                SUM(status = 'current') AS current,
                SUM(status = 'unknown') AS unknown,
                SUM(linkedin_url IS NOT NULL) AS withLinkedIn,
                SUM(company IS NOT NULL) AS withEmployer
         FROM student_summary`
      );
      return {
        students: row.students,
        byStatus: { graduated: row.graduated ?? 0, current: row.current ?? 0, unknown: row.unknown ?? 0 },
        withLinkedIn: row.withLinkedIn ?? 0,
        withEmployer: row.withEmployer ?? 0,
      };
    })
  );
});

// Choices for the filter controls, each with the number of students it would give.
//
// The numbers follow the filters in use. A choice is counted with every OTHER filter
// applied but not its own, so "Graduated 412" means: with the schools, years and search
// you have on, picking Graduated gives 412. The lists themselves never shrink: a choice
// that currently matches nobody is still there, with 0.
const FILTER_PARAMS = [
  "q", "status", "school", "level", "program_id", "admission_year", "graduation_year",
  "gender", "linkedin", "employer", "missing", "review", "early_exit", "source", "alumni_email",
];
app.get("/api/filters", (req, res) => {
  // every choice that exists, with its overall count
  const everything = cached("filters", () => ({
    statuses: counts("status"),
    levels: counts("level"),
    genders: counts("gender"),
    admissionYears: counts("admission_year"),
    graduationYears: counts("graduation_year"),
    schools: all(
      `SELECT p.school_code AS code, MAX(p.school) AS name FROM programs p
       WHERE p.school_code IS NOT NULL AND EXISTS (SELECT 1 FROM student_summary s WHERE s.school_code = p.school_code)
       GROUP BY p.school_code ORDER BY p.school_code`
    ),
    programs: all(
      `SELECT p.id, p.name, p.level, p.school_code FROM programs p
       WHERE EXISTS (SELECT 1 FROM student_summary s WHERE s.program_id = p.id) ORDER BY p.name, p.level`
    ),
  }));

  const filters = Object.fromEntries(FILTER_PARAMS.map((k) => [k, String(req.query[k] ?? "").trim()]));
  res.json(
    cached(`filters:${JSON.stringify(filters)}`, () => {
      // the students left when every filter except "skip" is applied
      const within = (skip) => {
        const f = studentFilter({ ...filters, [skip]: "" });
        return { sql: f.whereSql ? `${f.whereSql} AND` : "WHERE", params: f.params };
      };
      const countBy = (column, skip) => {
        const scope = within(skip);
        const rows = all(
          `SELECT ${column} AS value, COUNT(*) AS n FROM student_summary ${scope.sql} ${column} IS NOT NULL GROUP BY ${column}`,
          ...scope.params
        );
        return new Map(rows.map((r) => [String(r.value), r.n]));
      };
      const countWhere = (condition, skip) => {
        const scope = within(skip);
        return get(`SELECT COUNT(*) AS n FROM student_summary ${scope.sql} ${condition}`, ...scope.params).n;
      };
      const withCounts = (list, found) => list.map((item) => ({ ...item, n: found.get(String(item.value ?? item.code ?? item.id)) ?? 0 }));

      const linkedin = countBy("linkedin_status", "linkedin");
      return {
        statuses: withCounts(everything.statuses, countBy("status", "status")),
        levels: withCounts(everything.levels, countBy("level", "level")),
        genders: withCounts(everything.genders, countBy("gender", "gender")),
        admissionYears: withCounts(everything.admissionYears, countBy("admission_year", "admission_year")),
        graduationYears: withCounts(everything.graduationYears, countBy("graduation_year", "graduation_year")),
        schools: withCounts(everything.schools, countBy("school_code", "school")),
        programs: withCounts(everything.programs, countBy("program_id", "program_id")),
        linkedin: [
          { value: "has", n: countWhere("linkedin_url IS NOT NULL", "linkedin") },
          { value: "none", n: countWhere("linkedin_url IS NULL", "linkedin") },
          ...LINKEDIN_STATUSES.map((value) => ({ value, n: linkedin.get(value) ?? 0 })),
        ],
        employer: [
          { value: "known", n: countWhere("company IS NOT NULL", "employer") },
          { value: "unknown", n: countWhere("company IS NULL", "employer") },
        ],
        missing: [
          { value: "phone", n: countWhere("phone IS NULL", "missing") },
          { value: "email", n: countWhere("email IS NULL", "missing") },
        ],
        alumniEmail: [
          { value: "has", n: countWhere(HAS_ALUMNI_EMAIL, "alumni_email") },
          { value: "none", n: countWhere(`NOT ${HAS_ALUMNI_EMAIL}`, "alumni_email") },
        ],
        sources: sourceCounts(studentFilter({ ...filters, source: "" })),
        flags: {
          review: countWhere("review_count > 0", "review"),
          early_exit: countWhere("early_exit = 1", "early_exit"),
        },
      };
    })
  );
});

const SORTS = {
  name: "full_name COLLATE NOCASE",
  usn: "usn",
  joined: "admission_year",
  graduated: "graduation_year",
  cgpa: "cgpa",
};
const LINKEDIN_STATUSES = ["verified", "unverified", "review", "not_found", "not_searched"];

// The sets of spreadsheets a student's details can come from, in the order the filter lists
// them. The import writes one of these on every stored row (source_rows.source).
const SOURCES = [
  "admission", "master_2027", "graduation", "alumni_ids", "alumni_master", "passout", "combined", "data_xlsx", "dashboard",
];
const HAS_ALUMNI_EMAIL =
  "EXISTS (SELECT 1 FROM contacts c WHERE c.student_id = student_summary.student_id AND c.type = 'alumni_email')";

// How many of the students a filter selects appear in each source.
function sourceCounts(filter) {
  let found = new Map();
  try {
    const rows = all(
      `SELECT sr.source AS value, COUNT(DISTINCT sr.student_id) AS n FROM source_rows sr
       WHERE sr.source IS NOT NULL AND sr.student_id IN (SELECT student_id FROM student_summary ${filter.whereSql})
       GROUP BY sr.source`,
      ...filter.params
    );
    found = new Map(rows.map((r) => [r.value, r.n]));
  } catch (err) {
    // a database from before the import recorded sources: the filter simply shows no numbers
    log.warn("source counts not available; run the import again", { reason: err.message });
  }
  return SOURCES.map((value) => ({ value, n: found.get(value) ?? 0 }));
}

// Turns the filter and sort values of a request into SQL for the student_summary table.
// Shared by the list and the export, so both always select the same students.
function studentFilter(query) {
  const where = [];
  const params = [];
  const add = (sql, ...values) => {
    where.push(sql);
    params.push(...values);
  };
  const text = (name) => String(query[name] ?? "").trim();

  // q: every word must appear somewhere in the name, USN, program, contacts or company
  for (const word of text("q").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)) {
    add("search_text LIKE ? ESCAPE '\\'", `%${word.replace(/[\\%_]/g, "\\$&")}%`);
  }
  // status: one or more of these, comma-separated (the page shows them as ticks)
  const statuses = ["graduated", "current", "unknown"].filter((s) => text("status").split(",").includes(s));
  if (statuses.length) add(`status IN (${statuses.map(() => "?").join(", ")})`, ...statuses);
  // The filters below each take one or more values, comma-separated ("SOB,SOCSE").
  // Within one filter a student has to match any of the values; across filters, all of them.
  const list = (name) => [...new Set(text(name).split(",").map((v) => v.trim()).filter(Boolean))].slice(0, 60);
  const anyOf = (column, values) => {
    if (values.length) add(`${column} IN (${values.map(() => "?").join(", ")})`, ...values);
  };
  const ints = (name) => list(name).map((v) => parseInt(v, 10)).filter(Number.isInteger);
  const either = (conditions) => {
    if (conditions.length) where.push(conditions.length === 1 ? conditions[0] : `(${conditions.join(" OR ")})`);
  };

  anyOf("school_code", list("school"));
  anyOf("level", list("level"));
  anyOf("gender", list("gender").filter((g) => ["Male", "Female"].includes(g)));
  anyOf("program_id", ints("program_id"));
  anyOf("admission_year", ints("admission_year"));
  anyOf("graduation_year", ints("graduation_year"));

  const linkedin = list("linkedin");
  const linkedinStatuses = linkedin.filter((v) => LINKEDIN_STATUSES.includes(v));
  either([
    ...(linkedin.includes("has") ? ["linkedin_url IS NOT NULL"] : []),
    ...(linkedin.includes("none") ? ["linkedin_url IS NULL"] : []),
    ...(linkedinStatuses.length ? [`linkedin_status IN (${linkedinStatuses.map(() => "?").join(", ")})`] : []),
  ]);
  params.push(...linkedinStatuses);

  const employer = list("employer");
  either([...(employer.includes("known") ? ["company IS NOT NULL"] : []), ...(employer.includes("unknown") ? ["company IS NULL"] : [])]);
  const missing = list("missing");
  either([...(missing.includes("phone") ? ["phone IS NULL"] : []), ...(missing.includes("email") ? ["email IS NULL"] : [])]);

  if (text("review") === "1") add("review_count > 0");
  if (text("early_exit") === "1") add("early_exit = 1");

  // source: the student appears in any of the chosen sets of spreadsheets
  const sources = list("source").filter((v) => SOURCES.includes(v));
  if (sources.length) {
    add(
      `EXISTS (SELECT 1 FROM source_rows sr WHERE sr.student_id = student_summary.student_id
               AND sr.source IN (${sources.map(() => "?").join(", ")}))`,
      ...sources
    );
  }
  // alumni_email: "has", "none" (both ticked means everyone)
  const alumniEmail = list("alumni_email");
  either([
    ...(alumniEmail.includes("has") ? [HAS_ALUMNI_EMAIL] : []),
    ...(alumniEmail.includes("none") ? [`NOT ${HAS_ALUMNI_EMAIL}`] : []),
  ]);

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const sortColumn = SORTS[text("sort")] ?? SORTS.name;
  const direction = text("dir") === "desc" ? "DESC" : "ASC";

  // Name order can be read straight off an index; other columns put blanks last.
  const orderSql =
    sortColumn === SORTS.name
      ? `full_name COLLATE NOCASE ${direction}, usn`
      : `(${sortColumn} IS NULL), ${sortColumn} ${direction}, full_name COLLATE NOCASE, usn`;

  return { where, params, whereSql, orderSql };
}

// The part of a LinkedIn address that names the profile ("linkedin.com/in/<this>"), the same
// way the import compares two links.
const linkedinSlug = (url) => {
  const text = String(url).toLowerCase();
  const found = text.match(/linkedin\.com\/(?:in|pub)\/([^/?#\s]+)/);
  return (found ? found[1] : text).replace(/^[/\s]+|[/\s]+$/g, "");
};

// Some students have two different LinkedIn profiles on record, one from each search.
// Both are kept and both are shown: the main one first, then any other that is a different
// profile. This is display only. The LinkedIn filters still go by the main link.
function otherLinkedinLinks(mainUrl, profiles) {
  const seen = new Set(mainUrl ? [linkedinSlug(mainUrl)] : []);
  const others = [];
  for (const p of profiles) {
    if (!p.url || (p.status !== "verified" && p.status !== "unverified") || seen.has(linkedinSlug(p.url))) continue;
    seen.add(linkedinSlug(p.url));
    others.push(p);
  }
  return others;
}

// List students. Every filter is optional; see studentFilter above for their names.
app.get("/api/students", (req, res) => {
  const { limit, page, offset } = pageParams(req.query);
  const { where, params, whereSql, orderSql } = studentFilter(req.query);

  const key = JSON.stringify([whereSql, params, orderSql, limit, offset]);
  const queryStarted = performance.now();
  let fromCache = true;
  const result = cached(`list:${key}`, () => {
    fromCache = false;
    const total = cached(
      `count:${JSON.stringify([whereSql, params])}`,
      () => get(`SELECT COUNT(*) AS n FROM student_summary ${whereSql}`, ...params).n
    );
    const rows = all(
      `SELECT student_id AS id, usn, full_name, status, gender, admission_year, graduation_year, early_exit,
              program, level, school_code, specialization, phone, email, linkedin_url, linkedin_status,
              company, review_count
       FROM student_summary
       ${whereSql}
       ORDER BY ${orderSql}
       LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset
    );
    // second LinkedIn profiles of the students on this page
    const withLink = rows.filter((r) => r.linkedin_url);
    if (withLink.length) {
      const spare = all(
        `SELECT student_id, url, status FROM linkedin_profiles
         WHERE is_preferred = 0 AND url IS NOT NULL AND student_id IN (SELECT value FROM json_each(?))
         ORDER BY (status <> 'verified'), id`,
        JSON.stringify(withLink.map((r) => r.id))
      );
      for (const row of withLink) {
        const others = otherLinkedinLinks(row.linkedin_url, spare.filter((p) => p.student_id === row.id));
        if (others.length) row.linkedin_other = others.map((p) => ({ url: p.url, status: p.status }));
      }
    }
    return { total, rows };
  });
  const { total, rows } = result;
  dbLog.debug("student list", {
    id: req.id,
    filters: where.length,
    total,
    rows: rows.length,
    source: fromCache ? "cache" : "database",
    ms: (performance.now() - queryStarted).toFixed(2),
  });
  res.json({ total, page, limit, rows });
});

// ---------------------------------------------------------------- export to a file
//
//   /api/export/options    the columns that can be exported
//   /api/export/preview    the first rows of what would be exported, and the row count
//   /api/export/download   the file itself (CSV, opens in Excel)
//
// scope=filtered (default) uses the same filters as the list; scope=all exports
// every student (the master data). columns=usn,name,... picks the columns.

const ofStudent = (column) => `(SELECT ${column} FROM students WHERE id = student_summary.student_id)`;
const mainContact = (type) =>
  `(SELECT value FROM contacts WHERE student_id = student_summary.student_id AND type = '${type}' AND is_primary = 1)`;
const otherContacts = (types) =>
  `(SELECT group_concat(value, '; ') FROM contacts WHERE student_id = student_summary.student_id
     AND type IN (${types.map((t) => `'${t}'`).join(", ")}) AND is_primary = 0)`;
const latestGraduation = (column) =>
  `(SELECT ${column} FROM graduations WHERE student_id = student_summary.student_id ORDER BY graduation_year DESC LIMIT 1)`;
const firstJob = (column) => `(SELECT ${column} FROM employment WHERE student_id = student_summary.student_id ORDER BY id LIMIT 1)`;

// "on" marks the columns ticked to begin with.
const EXPORT_GROUPS = [
  {
    name: "Basic",
    columns: [
      { key: "usn", label: "USN", sql: "usn", on: true },
      { key: "name", label: "Name", sql: "full_name", on: true },
      {
        key: "status",
        label: "Status",
        sql: "CASE status WHEN 'graduated' THEN 'Graduated' WHEN 'current' THEN 'Current student' ELSE 'Unknown' END",
        on: true,
      },
      { key: "gender", label: "Gender", sql: "gender" },
      { key: "dob", label: "Date of birth", sql: ofStudent("date_of_birth") },
    ],
  },
  {
    name: "Academic",
    columns: [
      { key: "school", label: "School", sql: "school_code", on: true },
      { key: "program", label: "Program", sql: "program", on: true },
      { key: "level", label: "Level", sql: "level" },
      { key: "specialization", label: "Specialization", sql: "specialization", on: true },
      { key: "joined", label: "Joined (year)", sql: "admission_year", on: true },
      { key: "expected", label: "Expected completion", sql: ofStudent("expected_completion_year") },
    ],
  },
  {
    name: "Graduation",
    columns: [
      { key: "grad_year", label: "Graduation year", sql: "graduation_year", on: true },
      { key: "degree", label: "Degree awarded", sql: latestGraduation("degree") },
      { key: "major", label: "Major", sql: latestGraduation("major") },
      { key: "minor", label: "Minor", sql: latestGraduation("minor") },
      { key: "cgpa", label: "CGPA", sql: "cgpa" },
      { key: "rank_award", label: "Rank / award", sql: latestGraduation("rank_award") },
      { key: "early_exit", label: "Early exit", sql: "CASE WHEN early_exit = 1 THEN 'Yes' ELSE '' END" },
    ],
  },
  {
    name: "Contact",
    columns: [
      { key: "phone", label: "Phone", sql: "phone", on: true },
      { key: "other_phones", label: "Other phones", sql: otherContacts(["phone"]) },
      { key: "personal_email", label: "Personal email", sql: mainContact("personal_email"), on: true },
      { key: "college_email", label: "College email", sql: mainContact("college_email"), on: true },
      { key: "alumni_email", label: "Alumni email", sql: mainContact("alumni_email"), on: true },
      { key: "other_emails", label: "Other emails", sql: otherContacts(["personal_email", "college_email", "alumni_email"]) },
    ],
  },
  {
    name: "LinkedIn and work",
    columns: [
      { key: "linkedin", label: "LinkedIn", sql: "linkedin_url", on: true },
      {
        key: "linkedin_status",
        label: "LinkedIn status",
        sql: `CASE linkedin_status WHEN 'verified' THEN 'Verified' WHEN 'unverified' THEN 'Found, not verified'
              WHEN 'review' THEN 'Needs review' WHEN 'not_found' THEN 'Searched, not found' ELSE 'Never searched' END`,
      },
      { key: "company", label: "Company", sql: "company", on: true },
      { key: "role", label: "Role", sql: firstJob("role") },
      { key: "job_type", label: "Job type", sql: firstJob("job_type") },
      { key: "salary", label: "Salary", sql: firstJob("salary") },
    ],
  },
];
const EXPORT_COLUMNS = EXPORT_GROUPS.flatMap((g) => g.columns);
const exportLog = createLogger("export");

// Works out which students and columns a request asks for, and runs it.
function runExport(query, limit) {
  const scope = query.scope === "all" ? "all" : "filtered";
  const filter = studentFilter(scope === "all" ? { sort: query.sort, dir: query.dir } : query);
  const asked = String(query.columns ?? "").split(",").filter(Boolean);
  let columns = EXPORT_COLUMNS.filter((c) => (asked.length ? asked.includes(c.key) : c.on));
  if (!columns.length) columns = EXPORT_COLUMNS.filter((c) => c.on);

  const total = get(`SELECT COUNT(*) AS n FROM student_summary ${filter.whereSql}`, ...filter.params).n;
  // prepared directly, not through the statement cache: the SQL differs for every column choice
  const rows = db
    .prepare(
      `SELECT ${columns.map((c, i) => `${c.sql} AS c${i}`).join(", ")}
       FROM student_summary ${filter.whereSql}
       ORDER BY ${filter.orderSql} ${limit ? "LIMIT ?" : ""}`
    )
    .all(...filter.params, ...(limit ? [limit] : []))
    .map((row) => columns.map((_, i) => row[`c${i}`]));
  return { scope, filters: filter.where.length, columns, total, rows };
}

function csvCell(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return String(value);
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`; // stops a spreadsheet treating the cell as a formula
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

app.get("/api/export/options", (req, res) => {
  res.json({
    groups: EXPORT_GROUPS.map((g) => ({ name: g.name, columns: g.columns.map(({ key, label, on }) => ({ key, label, on: Boolean(on) })) })),
    students: get("SELECT COUNT(*) AS n FROM student_summary").n,
  });
});

app.get("/api/export/preview", (req, res) => {
  const { scope, columns, total, rows } = runExport(req.query, 10);
  res.json({ scope, total, columns: columns.map(({ key, label }) => ({ key, label })), rows });
});

app.get("/api/export/download", (req, res) => {
  const started = performance.now();
  const { scope, filters, columns, total, rows } = runExport(req.query);
  const lines = [columns.map((c) => csvCell(c.label)).join(","), ...rows.map((row) => row.map(csvCell).join(","))];
  const day = new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD
  const name = `alumni-${scope === "all" ? "master-data" : "filtered"}-${day}.csv`;
  exportLog.info("file downloaded", {
    id: req.id,
    scope,
    filters,
    rows: total,
    columns: columns.length,
    ms: (performance.now() - started).toFixed(1),
  });
  res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"` });
  res.send(`﻿${lines.join("\r\n")}\r\n`); // the first character tells Excel the file is UTF-8
});

// Adds to each phone number and email the list of spreadsheet rows it was found in:
// file, sheet, column and row. The file the import trusted most comes first.
function withSources(studentId, contacts) {
  const rows = all("SELECT file, sheet, row_number, data FROM source_rows WHERE student_id = ? ORDER BY id", studentId).map(
    (r) => ({ file: r.file, sheet: r.sheet, row: r.row_number, cells: Object.entries(JSON.parse(r.data)) })
  );
  return contacts.map((c) => {
    const sources = [];
    for (const r of rows) {
      const cell = r.cells.find(([, raw]) => {
        const text = String(raw).toLowerCase();
        return c.type === "phone" ? text.replace(/\D/g, "").includes(c.value) : text.includes(c.value);
      });
      if (cell) sources.push({ file: r.file, sheet: r.sheet, row: r.row, column: cell[0] });
    }
    const trusted = (s) => (s.file === c.source_file && s.sheet === c.source_sheet ? 0 : 1);
    sources.sort((a, b) => trusted(a) - trusted(b));
    if (!sources.length && c.source_file) sources.push({ file: c.source_file, sheet: c.source_sheet });
    return { type: c.type, value: c.value, is_primary: c.is_primary, sources };
  });
}

// Everything known about one student
app.get("/api/students/:id", (req, res) => {
  const id = parseInt(req.params.id, 10);
  const student = get(
    `SELECT s.*, p.name AS program, p.level AS program_level, p.school, p.school_code
     FROM students s LEFT JOIN programs p ON p.id = s.program_id WHERE s.id = ?`,
    id
  );
  if (!student) return res.status(404).json({ error: "Not found" });
  res.json({
    ...student,
    contacts: withSources(
      id,
      all(
        `SELECT type, value, is_primary, source_file, source_sheet FROM contacts
         WHERE student_id = ? ORDER BY type, is_primary DESC`,
        id
      )
    ),
    graduations: all("SELECT * FROM graduations WHERE student_id = ? ORDER BY graduation_year", id),
    linkedin: (() => {
      const profiles = all("SELECT * FROM linkedin_profiles WHERE student_id = ? ORDER BY is_preferred DESC, (status <> 'verified'), id", id);
      const main = profiles.find((p) => p.is_preferred);
      const alsoShown = new Set(main ? otherLinkedinLinks(main.url, profiles.filter((p) => !p.is_preferred)).map((p) => p.id) : []);
      return profiles.map((p) => ({ ...p, in_list: p.is_preferred || alsoShown.has(p.id) ? 1 : 0 }));
    })(),
    employment: all("SELECT * FROM employment WHERE student_id = ? ORDER BY id", id),
    review: all("SELECT DISTINCT kind, detail FROM review_items WHERE student_id = ? AND resolved = 0", id),
  });
});

// Chat with the local model: saved chats, temporary chats and compression (see chat.js).
app.use("/api", chatRouter);
// The side panel of the chat page: full result tables, edited searches, hand-edited read-only queries.
app.use("/api", resultsRouter);

// The page sends its own log lines here (errors, warnings and a few milestones),
// so browser problems show up in this terminal and in the log file.
const WEB_LEVELS = ["debug", "info", "warn", "error"];
let webWindow = { minute: 0, count: 0, warned: false };
app.post("/api/logs", (req, res) => {
  const entries = Array.isArray(req.body?.entries) ? req.body.entries.slice(0, 50) : [];
  const session = clean(req.body?.session, 12);
  const minute = Math.floor(Date.now() / 60000);
  if (webWindow.minute !== minute) webWindow = { minute, count: 0, warned: false };
  for (const entry of entries) {
    if (++webWindow.count > 300) {
      if (!webWindow.warned) webLog.warn("too many log lines from the page; dropping the rest of this minute");
      webWindow.warned = true;
      break;
    }
    const level = WEB_LEVELS.includes(entry?.level) ? entry.level : "info";
    const fields = { session };
    for (const [key, value] of Object.entries(entry?.fields || {}).slice(0, 12)) {
      fields[clean(key, 30).replace(/[^\w.-]/g, "_")] = clean(value, 300);
    }
    const message = `${clean(entry?.scope, 20) || "app"}: ${clean(entry?.message, 500)}`;
    if (entry?.stack && (level === "error" || level === "warn")) {
      webLog[level](message, fields, { stack: String(entry.stack).slice(0, 3000) });
    } else {
      webLog.at(level, message, fields);
    }
  }
  res.status(204).end();
});

app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));

// ---------------------------------------------------------------- built frontend

// After `npm run build`, the backend also serves the page itself, so the whole
// app runs from this one server (`npm start`) with compressed, cacheable files.
const dist = path.join(__dirname, "..", "frontend", "dist");
if (existsSync(path.join(dist, "index.html"))) {
  app.use("/assets", express.static(path.join(dist, "assets"), { immutable: true, maxAge: "1y" }));
  app.use(express.static(dist, { index: false }));
  app.use((req, res, next) => {
    if (req.method !== "GET") return next();
    res.set("Cache-Control", "no-cache");
    res.sendFile(path.join(dist, "index.html"));
  });
}

app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed" || err.type === "entity.too.large") {
    log.warn("request body rejected", { id: req.id, url: safeUrl(req.originalUrl), reason: err.type });
    return res.status(err.status || 400).json({ error: "Bad request" });
  }
  log.error("request failed", { id: req.id, method: req.method, url: safeUrl(req.originalUrl) }, err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Server error" });
});

const servesPage = existsSync(path.join(dist, "index.html"));
const server = app.listen(PORT, HOST, () => {
  log.info(`Backend running on http://localhost:${PORT}`, { node: process.version, pid: process.pid });
  log.info("Database ready", {
    file: DB_PATH,
    students: get("SELECT COUNT(*) AS n FROM students").n,
    review_items: get("SELECT COUNT(*) AS n FROM review_items WHERE resolved = 0").n,
  });
  if (servesPage) log.info(`Page (built version) at http://localhost:${PORT}`);
  else log.info("No built page found: use the dev page on http://localhost:3001, or run `npm run build`");
  log.info("Chat model", { model: CHAT_MODEL, ollama: OLLAMA_URL, context: CHAT_CONTEXT, chats: CHATS_DB_PATH });
  preloadModel();
  log.info("Logging", { level: LOG_LEVEL, folder: LOG_DIR });
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    log.error(`Port ${PORT} is already in use. Stop the other process using it and try again.`);
  } else {
    log.error("server error", {}, err);
  }
  exitAfterLogs(1);
});

// Problems nothing else caught
process.on("unhandledRejection", (reason) => {
  log.error("unhandled promise rejection", {}, reason instanceof Error ? reason : { stack: String(reason) });
});
process.on("uncaughtException", (err) => {
  log.error("uncaught exception; stopping", {}, err);
  exitAfterLogs(1);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    log.info("Stopping", { signal, requests_served: requestCount });
    server.close(() => exitAfterLogs(0));
    setTimeout(() => exitAfterLogs(0), 1500).unref(); // open chat streams must not block the exit
  });
}
