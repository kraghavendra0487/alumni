-- Alumni database schema.
-- Used by both the backend (db.js) and the import script (scripts/import_data.py).

CREATE TABLE IF NOT EXISTS programs (
  id          INTEGER PRIMARY KEY,
  level       TEXT NOT NULL CHECK (level IN ('UG', 'PG', 'Executive', 'PhD')),
  code        TEXT NOT NULL,              -- program code inside the USN, e.g. CSE, BBA
  name        TEXT NOT NULL,              -- clean degree name, e.g. B.Tech.
  school      TEXT,                       -- full school name
  school_code TEXT,                       -- e.g. SOCSE
  UNIQUE (level, code)
);

CREATE TABLE IF NOT EXISTS students (
  id                       INTEGER PRIMARY KEY,
  usn                      TEXT NOT NULL UNIQUE,
  full_name                TEXT NOT NULL,
  first_name               TEXT,
  middle_name              TEXT,
  last_name                TEXT,
  name_note                TEXT,          -- bracketed notes found next to the name, e.g. Re-registered
  gender                   TEXT CHECK (gender IN ('Male', 'Female')),
  date_of_birth            TEXT,          -- YYYY-MM-DD
  program_id               INTEGER REFERENCES programs (id),
  specialization           TEXT,
  previous_degree          TEXT,          -- degree held before joining (MBA students)
  admission_year           INTEGER,
  expected_completion_year INTEGER,
  status                   TEXT NOT NULL DEFAULT 'unknown'
                           CHECK (status IN ('graduated', 'current', 'unknown'))
);

CREATE TABLE IF NOT EXISTS contacts (
  id           INTEGER PRIMARY KEY,
  student_id   INTEGER NOT NULL REFERENCES students (id) ON DELETE CASCADE,
  type         TEXT NOT NULL CHECK (type IN ('phone', 'personal_email', 'college_email', 'alumni_email')),
  value        TEXT NOT NULL,
  is_primary   INTEGER NOT NULL DEFAULT 0,   -- 1 = best value of this type for the student
  source_file  TEXT,
  source_sheet TEXT,
  UNIQUE (student_id, type, value)
);

CREATE TABLE IF NOT EXISTS graduations (
  id              INTEGER PRIMARY KEY,
  student_id      INTEGER NOT NULL REFERENCES students (id) ON DELETE CASCADE,
  graduation_year INTEGER NOT NULL,
  degree          TEXT,                      -- degree awarded, as written in the graduation list
  major           TEXT,
  minor           TEXT,
  cgpa            REAL,
  credits         REAL,
  rank_award      TEXT,
  early_exit      INTEGER NOT NULL DEFAULT 0, -- 1 = listed on an "exit" sheet
  source_file     TEXT,
  source_sheet    TEXT,
  UNIQUE (student_id, graduation_year)
);

CREATE TABLE IF NOT EXISTS linkedin_profiles (
  id             INTEGER PRIMARY KEY,
  student_id     INTEGER NOT NULL REFERENCES students (id) ON DELETE CASCADE,
  effort         TEXT NOT NULL CHECK (effort IN ('batch_search', 'dashboard', 'manual_list')),
  status         TEXT NOT NULL CHECK (status IN ('verified', 'unverified', 'review', 'not_found')),
  url            TEXT,
  search_pass    INTEGER,                    -- batch_search only: 1 = first search, 2 = retry
  evidence       TEXT,
  match_score    REAL,
  education_line TEXT,
  note           TEXT,
  is_preferred   INTEGER NOT NULL DEFAULT 0, -- 1 = the link to show for this student
  source_file    TEXT,
  source_sheet   TEXT,
  UNIQUE (student_id, effort)
);

CREATE TABLE IF NOT EXISTS employment (
  id                  INTEGER PRIMARY KEY,
  student_id          INTEGER NOT NULL REFERENCES students (id) ON DELETE CASCADE,
  kind                TEXT NOT NULL CHECK (kind IN ('placement', 'linkedin', 'manual_list')),
  company             TEXT NOT NULL,
  role                TEXT,
  description         TEXT,                  -- workplace line as shown on LinkedIn
  job_type            TEXT,
  internship_duration TEXT,
  internship_stipend  TEXT,
  salary              TEXT,
  offer_status        TEXT,
  source_file         TEXT,
  source_sheet        TEXT
);

-- Untouched copy of every imported spreadsheet row (minus passwords, parents'
-- emails and certificate numbers), so any merged value can be traced back.
CREATE TABLE IF NOT EXISTS source_rows (
  id         INTEGER PRIMARY KEY,
  file       TEXT NOT NULL,
  sheet      TEXT NOT NULL,
  row_number INTEGER NOT NULL,
  student_id INTEGER REFERENCES students (id) ON DELETE SET NULL,
  data       TEXT NOT NULL,                  -- JSON: column heading -> value
  source     TEXT                            -- which set of files the row is from, e.g. admission, graduation
);

-- Things the import could not settle on its own and a person should look at.
CREATE TABLE IF NOT EXISTS review_items (
  id            INTEGER PRIMARY KEY,
  kind          TEXT NOT NULL,
  student_id    INTEGER REFERENCES students (id) ON DELETE CASCADE,
  source_row_id INTEGER REFERENCES source_rows (id) ON DELETE SET NULL,
  detail        TEXT NOT NULL,
  resolved      INTEGER NOT NULL DEFAULT 0
);

-- How the backend knows that an import has just rebuilt the data. The import drops this
-- table and creates it again empty. The backend then puts the admin-mode changes back on
-- top of the fresh data and writes one row here (see admin.js). Never fill it by hand.
-- The admin-mode tables themselves (admin_changes, admin_proposals) are created by admin.js
-- and are never dropped by the import, so the changes and their history survive it.
CREATE TABLE IF NOT EXISTS import_marker (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  replayed_at TEXT NOT NULL                -- date and time, ISO format
);

CREATE INDEX IF NOT EXISTS idx_students_name     ON students (full_name);
CREATE INDEX IF NOT EXISTS idx_students_program  ON students (program_id);
CREATE INDEX IF NOT EXISTS idx_students_status   ON students (status);
CREATE INDEX IF NOT EXISTS idx_contacts_student  ON contacts (student_id);
CREATE INDEX IF NOT EXISTS idx_contacts_value    ON contacts (value);
CREATE INDEX IF NOT EXISTS idx_grad_student      ON graduations (student_id);
CREATE INDEX IF NOT EXISTS idx_linkedin_student  ON linkedin_profiles (student_id);
CREATE INDEX IF NOT EXISTS idx_employment_student ON employment (student_id);
CREATE INDEX IF NOT EXISTS idx_source_student    ON source_rows (student_id);
CREATE INDEX IF NOT EXISTS idx_review_kind       ON review_items (kind);

-- One ready-to-display row per student, built from the tables above by summary.sql.
-- The list page reads only this table, which keeps searching and filtering fast.
CREATE TABLE IF NOT EXISTS student_summary (
  student_id      INTEGER PRIMARY KEY REFERENCES students (id) ON DELETE CASCADE,
  usn             TEXT NOT NULL,
  full_name       TEXT NOT NULL,
  status          TEXT NOT NULL,
  gender          TEXT,
  admission_year  INTEGER,
  graduation_year INTEGER,                   -- latest graduation year
  early_exit      INTEGER NOT NULL DEFAULT 0,
  cgpa            REAL,
  program_id      INTEGER,
  program         TEXT,
  level           TEXT,
  school_code     TEXT,
  specialization  TEXT,
  phone           TEXT,                      -- primary phone
  email           TEXT,                      -- best email: personal, else alumni, else college
  linkedin_url    TEXT,
  linkedin_status TEXT NOT NULL,             -- verified | unverified | review | not_found | not_searched
  company         TEXT,
  review_count    INTEGER NOT NULL DEFAULT 0,
  search_text     TEXT NOT NULL              -- lower-case name, USN, program, contacts and companies
);

DROP INDEX IF EXISTS idx_summary_name;
CREATE INDEX IF NOT EXISTS idx_summary_name_usn  ON student_summary (full_name COLLATE NOCASE, usn);
CREATE INDEX IF NOT EXISTS idx_summary_status    ON student_summary (status);
CREATE INDEX IF NOT EXISTS idx_summary_program   ON student_summary (program_id);
CREATE INDEX IF NOT EXISTS idx_summary_school    ON student_summary (school_code);
CREATE INDEX IF NOT EXISTS idx_summary_admission ON student_summary (admission_year);
CREATE INDEX IF NOT EXISTS idx_summary_grad      ON student_summary (graduation_year);
