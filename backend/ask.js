// Turns a question typed in the chat ("how many studnts graduted in 2024 from scool of bussiness")
// into a read-only database query, runs it, and describes the result.
//
// The language model does not choose the filters: in testing it picked the wrong field about
// half the time. Instead the question is matched against the database's own vocabulary (schools,
// programs, specializations, companies, names), with fuzzy matching for spelling mistakes. The
// page shows what was understood, so a wrong reading is visible rather than silent.
//
// Everything here only reads: it uses its own read-only connection and builds SELECT statements
// from fixed pieces, with every value passed as a parameter.

import { DatabaseSync } from "node:sqlite";
import { DB_PATH } from "./db.js";

const ro = new DatabaseSync(DB_PATH, { readOnly: true });
const all = (sql, ...params) => ro.prepare(sql).all(...params);
const get = (sql, ...params) => ro.prepare(sql).get(...params);

const MAX_ROWS = 500; // most rows a result ever holds (the side panel can ask for this many)
const PREVIEW_ROWS = 5; // rows shown inside the chat itself; the rest opens in the side panel
const PREVIEW_COLUMNS = 7;
const DEFAULT_ROWS = 25;
const ROWS_FOR_MODEL = 5; // rows the model is told about; the person sees the whole table

// ---------------------------------------------------------------- words

// "B.Tech." -> btech, "LL.M." -> llm, "Lowe's" -> lowes, "8.5" stays 8.5
export function words(text) {
  return (
    String(text)
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/['’`]/g, "")
      .replace(/(?<=[a-z])\.(?=[a-z])/g, "")
      .match(/[a-z0-9]+(?:\.[0-9]+)?/g) || []
  );
}
const key = (text) => words(text).join("");

// Edit distance that counts a swapped pair of letters as one mistake; gives up beyond `max`.
function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2 = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2] + 1);
      row.push(d);
      if (d < best) best = d;
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length];
}
// How many mistakes a word of this length may contain and still count as the same word.
const slack = (length) => (length <= 3 ? 0 : length <= 6 ? 1 : 2);
const close = (a, b) => a === b || distance(a, b, slack(Math.min(a.length, b.length))) <= slack(Math.min(a.length, b.length));

// Words the interpreter itself understands. A misspelling of one of these is corrected.
const CUE_WORDS = new Set(
  (
    "students student alumni alumnus alumna graduates graduated graduating graduate graduation passout passouts passed passing " +
    "current currently studying enrolled joined joining admitted admission admissions intake batch batches class year years " +
    "female females girls girl women woman ladies male males boys boy men guys gender " +
    "undergraduate undergraduates postgraduate postgraduates bachelors masters doctoral executive level " +
    "school schools department departments program programs programme degree degrees course courses specialization specialisation " +
    "specializing specialising specialized major stream branch company companies employer employers recruiter recruiters " +
    "working works worked employed placed hired interning employees employee unplaced unemployed placement placements " +
    "linkedin phone mobile email emails contact contacts number numbers details profile verified unverified " +
    "cgpa average highest lowest maximum minimum above below over under between greater less than atleast least most " +
    "count many number total list show find search give tell display names name sorted sort order ascending descending alphabetical " +
    "join joins dont doesnt didnt havent hasnt isnt arent wont cant not " +
    "topper toppers top first without with having missing each every wise breakdown distribution " +
    "early exit dropped dropout review flagged status unknown before after since until from"
  ).split(" ")
);

// Words that carry no search meaning. Whatever is left after these is treated as a possible name.
const FILLER = new Set(
  (
    "a an the of in on at by for to from with and or is are was were be been do does did have has had i me my we our you your it its " +
    "this that there here who whom whose which what when where how many much any anyone someone somebody everyone all " +
    "please pls kindly can could would will shall should may want need like see know tell show give get find search lookup look up " +
    "check display list lists fetch pull bring out view print share provide " +
    "student students alumni alumnus alumna graduate graduates people person persons candidates candidate members member folks " +
    "university college rvu rv database data records record info information detail details profile profiles about regarding " +
    "name names named called id ids usn email emails mail mails phone phones mobile number numbers contact contacts address linkedin link links " +
    "cgpa gpa grade grades score scores school schools department program programs programme degree degrees course courses " +
    "specialization specialisation specializing specialising specialized major stream branch company companies employer employers " +
    "working work works worked employed placed hired job jobs studying study doing currently now still also only just then so " +
    "year years batch batches class total count number each every per wise most least more less than as not no yes " +
    "highest lowest top best average avg mean sorted sort order ordered ascending descending first last " +
    "vs versus compare compared comparison ratio against " +
    "file files sheet sheets attached attachment uploaded upload excel csv spreadsheet document picture image photo listed recorded " +
    "he she his her hers him himself herself whose whom did does doing done went go going gone got gets getting " +
    "join joins joined joining after before currently presently present right into onto where whats whos " +
    "hi hii hello hey thanks thank ok okay them those these they their same above s t d"
  ).split(" ")
);

const SCHOOL_ALIASES = {
  SOCSE: ["computer science and engineering", "computer science engineering", "computer science", "cse", "cs", "socse", "engineering", "computing"],
  SOB: ["business", "business school", "sob", "management", "b school"],
  SODI: ["design and innovation", "design", "sodi"],
  SOEPP: ["economics and public policy", "economics", "public policy", "soepp"],
  SOFMCA: ["film media and creative arts", "film and media", "film", "media", "creative arts", "sofmca"],
  SOL: ["law", "sol", "legal studies"],
  SOLAS: ["liberal arts and sciences", "liberal arts", "solas"],
};
const PROGRAM_ALIASES = {
  btech: ["b tech", "bachelor of technology"],
  mtech: ["m tech", "master of technology"],
  bdes: ["b des", "bachelor of design"],
  mdes: ["m des", "master of design"],
  bcom: ["b com", "bachelor of commerce", "commerce"],
  bsc: ["b sc"],
  msc: ["m sc"],
  bba: ["bachelor of business administration"],
  mba: ["master of business administration"],
  bca: ["bachelor of computer applications"],
  llm: ["ll m", "master of laws"],
  phd: ["ph d", "doctorate"],
};
const EDGE_WORDS = new Set("in of and the for with to a an on at by or".split(" "));
// Other ways people say a specialization. Each key is matched inside the stored names (letters only).
const SPECIALIZATION_ALIASES = {
  gfm: ["finance", "financial", "global financial markets", "financial markets"],
  globalfinancialmarkets: ["gfm", "finance"],
  aiandds: ["data science", "ai and data science", "ai ds"],
  aiml: ["ai ml", "ai and ml", "ai", "ml", "artificial intelligence", "machine learning", "artificial intelligence and machine learning"],
  userexperiencedesign: ["ux", "ux design", "user experience"],
};
// Too common in company names to identify one on their own.
const COMPANY_COMMON = new Set(
  "the of and india indian global group systems system software technologies technology tech solutions services service private pvt ltd limited llp inc corp corporation company co international consulting consultancy digital labs lab bank financial finance capital design media university school college institute business management data science cyber law arts".split(
    " "
  )
);

// ---------------------------------------------------------------- what the database contains

let vocabulary = null;

function loadVocabulary() {
  const version = get("PRAGMA data_version").data_version;
  if (vocabulary?.version === version) return vocabulary;

  // phrase -> { field, values, label }. The first entry for a phrase wins, so add in order of preference.
  const phrases = new Map();
  const add = (phrase, entry) => {
    const text = words(phrase).join(" ");
    if (!text) return;
    const existing = phrases.get(text);
    if (!existing) phrases.set(text, { ...entry, values: [...entry.values] });
    else if (existing.field === entry.field) existing.values = [...new Set([...existing.values, ...entry.values])];
    else if (entry.whole) {
      // the same words are also the full name of something else ("computer science": a school and a specialization)
      const other = (existing.alts ||= []).find((a) => a.field === entry.field);
      if (other) other.values = [...new Set([...other.values, ...entry.values])];
      else existing.alts.push({ field: entry.field, values: [...entry.values], label: entry.label });
    }
  };

  // programs: the full name, the degree on its own ("bsc" = every B.Sc.), and common spellings
  const programs = all(
    `SELECT p.id, p.name, p.level, p.school_code FROM programs p
     WHERE EXISTS (SELECT 1 FROM student_summary s WHERE s.program_id = p.id)`
  );
  const programName = new Map(programs.map((p) => [p.id, p.name]));
  for (const p of programs) add(p.name, { field: "program", values: [p.id], label: p.name });
  const byDegree = new Map();
  for (const p of programs) {
    for (const [i, token] of words(p.name).entries()) {
      if (i > 0 && token !== "llb") continue; // the degree is the first word; LL.B. is also searched for on its own
      if (!byDegree.has(token)) byDegree.set(token, []);
      byDegree.get(token).push(p.id);
    }
  }
  for (const [degree, ids] of byDegree) {
    if (degree.length < 3) continue;
    const names = [...new Set(ids.map((id) => programName.get(id)))];
    const label = names.length === 1 ? names[0] : `${degree.toUpperCase()} programs`;
    add(degree, { field: "program", values: ids, label });
    for (const alias of PROGRAM_ALIASES[degree] || []) add(alias, { field: "program", values: ids, label });
  }

  // schools
  const schools = all("SELECT school_code AS code, MAX(school) AS name FROM programs WHERE school_code IS NOT NULL GROUP BY school_code");
  const schoolName = new Map(schools.map((s) => [s.code, s.name]));
  for (const s of schools) {
    const entry = { field: "school", values: [s.code], label: s.name };
    add(s.name, entry);
    add(s.name.replace(/^school of /i, ""), entry);
    add(s.code, entry);
    for (const alias of SCHOOL_ALIASES[s.code] || []) add(alias, entry);
  }

  // companies: the whole name, and its first word when that word is distinctive
  const companies = all("SELECT company AS name, COUNT(DISTINCT student_id) AS n FROM employment GROUP BY company").filter((c) => key(c.name));
  for (const c of companies) add(c.name, { field: "company", values: [c.name], label: c.name, needsCue: words(c.name).length === 1 });
  for (const c of companies) {
    const tokens = words(c.name);
    if (tokens.length > 1 && tokens[0].length >= 3 && !COMPANY_COMMON.has(tokens[0]) && !CUE_WORDS.has(tokens[0]) && !FILLER.has(tokens[0])) {
      add(tokens[0], { field: "company", values: [c.name], label: tokens[0], needsCue: true });
    }
  }

  // specializations are typed inconsistently ("Data Science", "DataScience", "DATA SCIENCE"), so
  // any run of words inside one finds every spelling that contains it
  const specializations = all("SELECT DISTINCT specialization AS name FROM student_summary WHERE specialization IS NOT NULL").map((s) => s.name);
  const specKey = new Map();
  for (const name of specializations) {
    const k = key(name);
    if (!specKey.has(k)) specKey.set(k, []);
    specKey.get(k).push(name);
  }
  const edge = (t) => t.length < 3 || EDGE_WORDS.has(t); // a phrase does not start or end with "in", "of", "and"
  const stem = (t) => (t.length > 6 ? t.slice(0, 6) : t);
  const byStem = new Map(); // "financ" -> every specialization with a word that starts that way
  for (const names of specKey.values()) {
    for (const t of names.flatMap((name) => words(name))) {
      if (t.length < 4 || EDGE_WORDS.has(t)) continue;
      if (!byStem.has(stem(t))) byStem.set(stem(t), new Set());
      for (const name of names) byStem.get(stem(t)).add(name);
    }
  }
  for (const [k, names] of specKey) {
    for (const name of names) {
      const tokens = words(name);
      for (let size = tokens.length; size >= 1; size--) {
        for (let start = 0; start + size <= tokens.length; start++) {
          const run = tokens.slice(start, start + size);
          if (edge(run[0]) || edge(run.at(-1))) continue;
          // "btech cse" is a program and a school, even if some specialization is typed that way
          if (run.every((t) => ["program", "school"].includes(phrases.get(t)?.field))) continue;
          if (size === 1 && run[0].length < 4 && tokens.length !== 1) continue;
          if (size === 1 && tokens.length !== 1 && (FILLER.has(run[0]) || CUE_WORDS.has(run[0]))) continue; // "data" alone is not Data Science
          const values = size === 1 && run[0].length >= 4 ? [...(byStem.get(stem(run[0])) || names)] : names;
          add(run.join(" "), { field: "specialization", values, label: size === tokens.length ? name : run.join(" "), whole: size === tokens.length });
        }
      }
    }
    add(k, { field: "specialization", values: names, label: names[0] });
  }
  for (const [k, aliases] of Object.entries(SPECIALIZATION_ALIASES)) {
    const names = [...specKey].filter(([other]) => other.includes(k)).flatMap(([, list]) => list);
    if (names.length) for (const alias of aliases) add(alias, { field: "specialization", values: names, label: alias });
  }

  // every word of every name, to tell a name from a typo
  const people = all("SELECT student_id AS id, full_name FROM student_summary").map((p) => ({ id: p.id, tokens: words(p.full_name) }));
  const nameWords = new Set(people.flatMap((p) => p.tokens));

  const known = new Set(CUE_WORDS);
  for (const word of FILLER) if (word.length >= 4) known.add(word); // "thre" is "there", not part of a name
  const ownWords = new Set(known); // everything added after this comes from the data
  for (const phrase of phrases.keys()) for (const token of phrase.split(" ")) if (token.length >= 4 && !/\d/.test(token)) known.add(token);

  const yearCounts = (column) => new Map(all(`SELECT ${column} AS y, COUNT(*) AS n FROM student_summary WHERE ${column} IS NOT NULL GROUP BY 1`).map((r) => [r.y, r.n]));

  vocabulary = {
    version,
    phrases: [...phrases].map(([text, entry]) => ({ text, size: text.split(" ").length, ...entry })).sort((a, b) => b.size - a.size || b.text.length - a.text.length),
    programName,
    schoolName,
    companies,
    people,
    nameWords,
    known: [...known],
    knownSet: known,
    ownWords,
    joined: yearCounts("admission_year"),
    graduated: yearCounts("graduation_year"),
  };
  return vocabulary;
}

// ---------------------------------------------------------------- understanding a question

const JOIN_CUE = /^(joined|joining|join|joins|admitted|admission|admissions|enrolled|enrollment|enrolment|intake|entered|started)$/;
const GRAD_CUE = /^(graduated|graduating|graduate|graduates|graduation|passout|passouts|passed|passing|alumni|alumnus|convocation|completed|finished)$/;
const FIELD = "schools?|departments?|programs?|programmes?|degrees?|courses?|speciali[sz]ations?|majors?|streams?|branch(?:es)?|levels?|genders?|compan(?:y|ies)|employers?|recruiters?|organi[sz]ations?|status(?:es)?|joining years?|admission years?|intake|graduation years?|passout years?|batch(?:es)?|years?";
function fieldOf(word) {
  if (/^(school|department)/.test(word)) return "school";
  if (/^(program|degree|course)/.test(word)) return "program";
  if (/^(speciali|major|stream|branch)/.test(word)) return "specialization";
  if (/^level/.test(word)) return "level";
  if (/^gender/.test(word)) return "gender";
  if (/^(compan|employer|recruiter|organi)/.test(word)) return "company";
  if (/^status/.test(word)) return "status";
  if (/^(joining|admission|intake)/.test(word)) return "joined_year";
  if (/^(graduation|passout)/.test(word)) return "graduation_year";
  return "year"; // "by year", "by batch": settled later
}

const MORE = "above|over|greater than|more than|higher than|atleast|at least|minimum|min|not less than|exceeding";
const LESS = "below|under|less than|lower than|atmost|at most|maximum|max|upto|up to|not more than";
const NUM = "(\\d{1,2}(?:\\.\\d+)?)";
const GRADE = "cgpa|gpa|grades?|scores?|pointers?";

// Reads a question. `previous` is the reading of the last question in the chat, used for
// follow-ups such as "how many of them are women?".
export function interpret(question, previous = null, options = {}) {
  const v = loadVocabulary();
  const notes = [];
  const filters = {};
  const out = { filters, notes, group: null, measure: null, sort: null, limit: null, show: {} };

  let text = String(question).slice(0, 600).toLowerCase();
  const emails = text.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) || [];
  for (const email of emails) text = text.replace(email, " ");
  text = text
    .replace(/[–—]/g, "-")
    .replace(/>=/g, " atleast ")
    .replace(/<=/g, " atmost ")
    .replace(/>/g, " above ")
    .replace(/</g, " below ")
    .replace(/(20\d{2})\s*-\s*(20\d{2})/g, "$1 to $2")
    .replace(/\be[\s-]?mail/g, "email")
    .replace(/\bpass(ed)?[\s-]out/g, "passout")
    .replace(/\blinked[\s-]in\b/g, "linkedin");

  // Decisions already made for this question (by the person, or by checking the data), and the
  // points still open. `settle` returns the option to go with: the decided one, else the first.
  const decided = options.decided || {};
  out.doubts = [];
  const settle = (key, text, ask, choices) => {
    const made = choices.find((c) => c.id === decided[key]);
    if (!made) out.doubts.push({ key, text, ask, options: choices.map(({ id, label }) => ({ id, label })) });
    return made || choices[0];
  };

  // 1. spelling: a word that is not a known word or a name, but is one or two letters away from one
  const corrected = [];
  let tokens = words(text).map((token) => {
    if (decided[`word:${token}`] !== undefined) return decided[`word:${token}`] || token; // settled already
    if (options.noSpelling || token.length < 4 || /\d/.test(token) || v.knownSet.has(token) || v.nameWords.has(token) || FILLER.has(token)) return token;
    const max = token.length <= 7 ? 1 : 2;
    let best = null;
    let bestDistance = max + 1;
    const near = []; // every word within reach
    // between two equally close words ("studens": student, students) take the one that starts the same way for longest
    const shared = (word) => {
      let n = 0;
      while (n < token.length && token[n] === word[n]) n++;
      return n;
    };
    for (const word of v.known) {
      const d = distance(token, word, max);
      if (d > max) continue;
      // A short word is only corrected to one of the interpreter's own words. Otherwise ordinary
      // words turn into data: "code" into the specialization "core", "date" into "data".
      if (token.length < 6 && !v.ownWords.has(word)) continue;
      near.push({ word, d });
      if (d < bestDistance || (d === bestDistance && shared(word) > shared(best))) [best, bestDistance] = [word, d];
    }
    if (!best) return token;
    // Several words from the data are equally close: that is a guess, so it is put to the person.
    const rivals = [...new Set(near.filter((n) => n.d === bestDistance && !v.ownWords.has(n.word)).map((n) => n.word))];
    if (!v.ownWords.has(best) && rivals.length > 1) {
      const choice = settle(`word:${token}`, token, `I am not sure what “${token}” is. Which did you mean?`, [
        ...rivals.slice(0, 4).map((word) => ({ id: word, label: `“${word}”` })),
        { id: "", label: `Keep “${token}” exactly as typed` },
      ]);
      if (!choice.id) return token;
      best = choice.id;
    }
    corrected.push(`${token} → ${best}`);
    return best;
  });
  if (corrected.length) notes.push(`Read ${corrected.slice(0, 6).join(", ")}`);

  const original = ` ${tokens.join(" ")} `; // after spelling, before anything is taken out
  const has = (re) => re.test(original);

  // not a search at all
  out.chat =
    has(/ (sql|query|queries|explain|define|definition|translate) /) ||
    has(/ (how to|how do i|how can i|what does|what do you|who are you|can you help|meaning of|stand for|stands for) /) ||
    has(/ (write|draft|compose|rewrite|rephrase|summari[sz]e|proofread|reply to) /);

  // "what is machine learning", "explain data science": a request to explain, unless it goes on to ask about people or numbers
  const explaining = /^ (what is|what are|whats|what does|explain|define|describe) /.test(original) && !has(/ (students?|alumni|graduates?|people|cgpa|average|highest|lowest|total|count|number|email|phone|company|batch|year|\d+) /);

  // 2. years, on the word list so the words around each year can be looked at
  const isYear = (t) => /^20[0-4]\d$/.test(t);
  const yearSpans = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!isYear(tokens[i])) continue;
    let from = Number(tokens[i]);
    let to = from;
    let start = i;
    let end = i;
    if (["to", "and", "till", "until", "through"].includes(tokens[i + 1]) && isYear(tokens[i + 2] || "")) {
      to = Number(tokens[i + 2]);
      end = i + 2;
      if (["between", "from"].includes(tokens[i - 1])) start = i - 1;
    } else {
      let b = i - 1;
      while (b >= 0 && ["in", "the", "year", "of", "batch", "during"].includes(tokens[b])) b--;
      const before = tokens[b];
      const two = `${tokens[b - 1] || ""} ${before || ""}`;
      if (["after", "post"].includes(before)) [from, to, start] = [from + 1, null, b];
      else if (before === "since" || tokens[i + 1] === "onwards" || tokens[i + 1] === "onward") [to, start] = [null, ["since", "from"].includes(before) ? b : i];
      else if (["before"].includes(before) || two === "prior to") [from, to, start] = [null, to - 1, b];
      else if (["until", "till", "upto"].includes(before) || two === "up to") [from, start] = [null, b];
      if (tokens[i + 1] === "onwards" || tokens[i + 1] === "onward") end = i + 1;
    }
    if (from !== null && to !== null && from > to) [from, to] = [to, from];
    // which year is meant: the nearest "joined" or "graduated" word decides
    let kind = null;
    let cueAt = -1;
    const joinedACompany = /\b(company|companies|employer|employers|firm|organi[sz]ation|job)\b/.test(tokens.join(" "));
    for (let d = 1; d <= 5 && !kind; d++) {
      for (const at of [start - d, end + d]) {
        const t = tokens[at];
        if (!t || (at > end && d > 2)) continue;
        if (JOIN_CUE.test(t) && !joinedACompany) [kind, cueAt] = ["joined", at];
        else if (GRAD_CUE.test(t)) [kind, cueAt] = ["graduated", at];
        if (kind) break;
      }
    }
    yearSpans.push({ from, to, kind, start, end, cueAt, label: tokens.slice(start, end + 1).join(" ") });
    i = end;
  }
  for (const span of yearSpans) {
    for (let i = span.start; i <= span.end; i++) tokens[i] = "|";
    if (span.cueAt >= 0 && JOIN_CUE.test(tokens[span.cueAt])) tokens[span.cueAt] = "|"; // "joined" has done its job
    for (const at of [span.start - 1, span.start - 2, span.end + 1]) if (["in", "of", "during", "batch", "year", "class"].includes(tokens[at])) tokens[at] = "|";
  }

  let s = ` ${tokens.join(" ")} `;
  // Takes every match of `re` out of the sentence and hands it to `fn`.
  const take = (re, fn) => {
    s = s.replace(re, (...m) => (fn(...m) === false ? m[0] : m[0].endsWith(" ") ? " | " : " |"));
  };

  // 3. numbers: how many to show, CGPA limits
  take(new RegExp(` (?:${GRADE}) (?:is |was |of |are )?between ${NUM} (?:and|to) ${NUM}(?= )`, "g"), (m, a, b) => {
    if (a > 10 || b > 10) return false;
    filters.min_cgpa = Math.min(a, b);
    filters.max_cgpa = Math.max(a, b);
  });
  take(new RegExp(` (?:${GRADE}) (?:is |was |of |are )?(${MORE}|${LESS}) ${NUM}(?= )`, "g"), (m, how, n) => {
    if (n > 10) return false;
    filters[new RegExp(`^(${MORE})$`).test(how) ? "min_cgpa" : "max_cgpa"] = Number(n);
  });
  take(new RegExp(` (${MORE}|${LESS}) ${NUM} (?:${GRADE})(?= )`, "g"), (m, how, n) => {
    if (n > 10) return false;
    filters[new RegExp(`^(${MORE})$`).test(how) ? "min_cgpa" : "max_cgpa"] = Number(n);
  });
  take(new RegExp(` ${NUM} (?:plus|and above|or above|or more|and more|or higher|and higher) (?:${GRADE})?(?= )`, "g"), (m, n) => {
    if (n > 10 || !has(/ (cgpa|gpa|grade|grades|pointer|pointers) /)) return false;
    filters.min_cgpa = Number(n);
  });
  take(new RegExp(` ${NUM} pointers?(?= )`, "g"), (m, n) => {
    if (n > 10) return false;
    filters.min_cgpa = Number(n);
  });
  take(new RegExp(` (?:cgpa|gpa) (?:of |is |equal to )?${NUM}(?= )`, "g"), (m, n) => {
    if (n > 10) return false;
    filters.min_cgpa = Number(n);
  });
  // 4. counting per group
  take(new RegExp(` (?:grouped by|group by|breakdown by|break down by|split by|distribution by|by|per|each|every|across|for each|in each|for every) (${FIELD})(?! of)(?= )`, "g"), (m, word) => {
    out.group = fieldOf(word);
  });
  take(new RegExp(` (${FIELD}) ?wise(?= )`, "g"), (m, word) => {
    out.group = fieldOf(word);
  });
  take(new RegExp(` (which|what|top|most common|popular|biggest|major) (\\d+ )?(${FIELD})(?! of)(?= )`, "g"), (m, lead, n, word) => {
    if (/^(which|what)$/.test(lead) && !has(/ (most|highest|maximum|largest|biggest|top|least|fewest|lowest|popular|common) /)) return false;
    out.group = fieldOf(word);
    if (n) out.limit = Number(n);
  });

  take(/ (top|first|best|only|limit) (\d{1,3})(?= )/g, (m, word, n) => {
    out.limit = Number(n);
    if (word === "top" || word === "best") out.ranked = true;
  });
  take(/ (\d{1,3}) (?=(students|alumni|people|names|toppers|results|rows|records) )/g, (m, n) => {
    out.limit = Number(n);
  });

  // 5. calculations and order
  take(/ (?:average|avg|mean) (?:of )?(?:the )?(?:cgpa|gpa|grades?|scores?)(?= )/g, () => {
    out.measure = "average";
  });
  take(/ (?:cgpa|gpa) (?:average|avg|mean)(?= )/g, () => {
    out.measure = "average";
  });
  take(/ (highest|maximum|max|top|best|lowest|minimum|min|least|worst) (?:cgpa|gpa|grades?|scores?)(?= )/g, (m, word) => {
    out.measure = /^(highest|maximum|max|top|best)$/.test(word) ? "highest" : "lowest";
  });
  take(/ (?:toppers?|rank holders?)(?= )/g, () => {
    out.ranked = true;
  });
  take(/ (?:sort(?:ed)?|order(?:ed)?|arranged?) (?:them |it |the list )?by (name|cgpa|gpa|joining year|admission year|graduation year|passout year|year|batch)(?: in)?(?: (ascending|descending|asc|desc))?(?= )/g, (m, field, direction) => {
    const column = /^(cgpa|gpa)$/.test(field) ? "cgpa" : field === "name" ? "name" : /^(joining|admission)/.test(field) ? "joined" : "graduated";
    out.sort = { by: column, desc: direction ? /^desc/.test(direction) : column === "cgpa" };
  });
  take(/ (?:alphabetical(?:ly)?|a to z)(?= )/g, () => {
    out.sort = { by: "name", desc: false };
  });

  // 6. the database's own words: programs, schools, companies, specializations (longest phrase first)
  const present = new Set(s.split(" "));
  const companyCue = / (?:at|for|with|by|company|employees?|employers?|joined) $/;
  const companyAfter = /^(?:employees?|staff|alumni|people|company|students|graduates|placements?|hires?|folks|interns?) /;
  const aboutWork = has(/ (working|works|worked|work|employed|placed|hired|company|companies|employer|employers|employees?|job|jobs|interning|recruited) /);
  const found = [];
  for (const phrase of v.phrases) {
    if (!present.has(phrase.text.split(" ")[0])) continue;
    const needle = ` ${phrase.text} `;
    let at = s.indexOf(needle);
    while (at >= 0) {
      const usable = !phrase.needsCue || aboutWork || companyCue.test(s.slice(0, at + 1)) || companyAfter.test(s.slice(at + needle.length));
      if (usable) {
        found.push(phrase);
        s = `${s.slice(0, at)} | ${s.slice(at + needle.length)}`;
        at = s.indexOf(needle);
      } else {
        at = s.indexOf(needle, at + 1);
      }
    }
  }
  const called = (entry) =>
    entry.field === "school" ? `The ${entry.label} (every program in it)` : entry.field === "program" ? `The program ${entry.label}` : entry.field === "company" ? `The company ${entry.label}` : `The specialization “${entry.label}”`;
  for (const phrase of found) {
    let use = phrase;
    if (phrase.alts?.length) {
      use = settle(
        `phrase:${phrase.text}`,
        phrase.text,
        `“${phrase.text}” is the name of more than one thing here. Which do you mean?`,
        [phrase, ...phrase.alts].map((entry) => ({ id: entry.field, label: called(entry), entry }))
      ).entry;
    }
    filters[use.field] = [...new Set([...(filters[use.field] || []), ...use.values])];
    if (use.field === "specialization") filters.specialization_label = [...new Set([...(filters.specialization_label || []), use.label])];
  }

  // a company named after "working at ..." that the database does not contain as written
  take(/ (?:working|works|work|worked|employed|placed|hired|interning|interned|employees?) (?:at|in|for|with|by|of|from) ((?:[a-z0-9]+ ){1,4}?)(?=\||who |with |and |having |from |in |$)/g, (m, name) => {
    const wanted = name.trim();
    if (!wanted || wanted.split(" ").every((t) => FILLER.has(t))) return false;
    const k = key(wanted);
    const near = v.companies.filter((c) => close(key(c.name), k) || close(words(c.name)[0], k)).map((c) => c.name);
    if (near.length) {
      filters.company = [...new Set([...(filters.company || []), ...near])];
      notes.push(`Read “${wanted}” as ${near.slice(0, 3).join(", ")}`);
    } else {
      filters.company_like = wanted;
      notes.push(`No company in the data is called “${wanted}”`);
    }
  });

  // 7. yes/no facts
  const THING = "linkedin|phone|mobile|contact number|email|mail|company|employer|job|placement|cgpa";
  const thing = (word) => (/linkedin/.test(word) ? "has_linkedin" : /phone|mobile|contact/.test(word) ? "has_phone" : /mail/.test(word) ? "has_email" : /cgpa/.test(word) ? "has_cgpa" : "has_company");
  take(new RegExp(` (?:no|without|missing|not having|dont have|do not have|doesnt have|does not have|lacking|lack|with no|have no|has no|having no|not on) (?:a |an |any |their )?(${THING})(?: profile| link| id| number| address| details)?s?(?= )`, "g"), (m, word) => {
    filters[thing(word)] = false;
  });
  take(new RegExp(` (?:with|having|have|has|got|who have|who has) (?:a |an |their )?(${THING})(?: profile| link| id| number| address| details)?s?(?= )`, "g"), (m, word) => {
    filters[thing(word)] = true;
  });
  take(/ (unverified|verified) linkedin(?= )| linkedin (?:is )?(unverified|verified)(?= )/g, (m, a, b) => {
    filters.linkedin_status = a || b;
  });
  take(/ (?:whose )?(?:employer|company|job|workplace) (?:is |are |we |you )?(?:known|recorded|know|on record|on file|available)(?= )/g, () => {
    filters.has_company = true;
  });
  take(/ (?:whose )?(?:employer|company|job|workplace) (?:is |are )?(?:not known|unknown|not recorded|missing)(?= )/g, () => {
    filters.has_company = false;
  });
  take(/ (?:not placed|unplaced|unemployed|not working|not employed|jobless|no job|without a job)(?= )/g, () => {
    filters.has_company = false;
  });
  take(/ (?:early exit|early exits|exited early|dropped out|dropouts?|drop outs?|left early|discontinued)(?= )/g, () => {
    filters.early_exit = true;
  });
  take(/ (?:needs? review|to review|flagged|needing review)(?= )/g, () => {
    filters.review = true;
  });

  // 8. status, gender, level
  take(/ (?:unknown status|status unknown|status is unknown)(?= )/g, () => {
    filters.status = ["unknown"];
  });
  take(/ (?:alumni|alumnus|alumna|graduates|graduated|graduate|passouts?|passed)(?= )/g, () => {
    filters.status = ["graduated"];
  });
  take(/ (?:current|currently studying|studying|enrolled|ongoing|still studying|present)(?= )/g, () => {
    filters.status = ["current"];
  });
  const genders = new Set();
  take(/ (?:female|females|girls?|women|woman|ladies|lady)(?= )/g, () => {
    genders.add("Female");
  });
  take(/ (?:male|males|boys?|men|man|guys|gents)(?= )/g, () => {
    genders.add("Male");
  });
  if (genders.size === 1) filters.gender = [...genders][0];
  if (genders.size === 2) {
    // "boys vs girls": count both, side by side
    if (out.group && out.group !== "gender") out.split = "gender";
    else out.group = "gender";
  }
  take(/ (?:ug|undergraduates?|undergrads?|bachelors?)(?= )/g, () => {
    filters.level = [...new Set([...(filters.level || []), "UG"])];
  });
  take(/ (?:pg|postgraduates?|postgrads?|masters?)(?= )/g, () => {
    filters.level = [...new Set([...(filters.level || []), "PG"])];
  });
  take(/ (?:doctoral|doctorate)(?= )/g, () => {
    filters.level = [...new Set([...(filters.level || []), "PhD"])];
  });
  take(/ (?:placed|employed|working|hired|have jobs|got jobs|got placed)(?= )/g, () => {
    if (!filters.company && !filters.company_like && filters.has_company === undefined) filters.has_company = true;
  });

  // 9. years, now that the status is known
  for (const span of yearSpans) {
    let kind = span.kind;
    if (!kind) {
      const y = span.from ?? span.to;
      if (filters.status?.includes("current")) {
        kind = "joined"; // a current student has not graduated
      } else {
        const when = span.from !== null && span.to !== null ? (span.from === span.to ? `in ${y}` : `between ${span.from} and ${span.to}`) : span.from !== null ? `in ${y} or later` : `in ${y} or earlier`;
        const likelier = span.from === null || span.to === null || (!v.graduated.has(y) && v.joined.has(y)) ? "joined" : "graduated";
        const both = [
          { id: "graduated", label: `Graduated ${when}` },
          { id: "joined", label: `Joined ${when}` },
        ];
        kind = settle("year", span.label, `“${span.label}” could be the year of graduating or the year of joining. Which do you mean?`, likelier === "joined" ? both.reverse() : both).id;
      }
    }
    const name = kind === "joined" ? "joined" : "graduated";
    if (span.from !== null) filters[`${name}_from`] = span.from;
    if (span.to !== null) filters[`${name}_to`] = span.to;
  }
  if (out.group === "year") out.group = filters.status?.includes("current") ? "joined_year" : "graduation_year";

  // 10. identifiers and free text
  take(/ ([a-z0-9]*\d[a-z0-9]*[a-z][a-z0-9]*|[a-z][a-z0-9]*\d[a-z0-9]*)(?= )/g, (m, token) => {
    if (token.length < 6) return false;
    filters.usn = token.toUpperCase();
  });
  take(/ (\d{7,})(?= )/g, (m, digits) => {
    filters.text = [...(filters.text || []), digits];
  });
  if (emails.length) filters.text = [...(filters.text || []), ...emails];

  // 11. what the person wants to see
  out.count = has(/ (how many|count|number of|no of|total|strength) /);
  out.show.contact = has(/ (email|emails|mail|mails|phone|phones|mobile|contact|contacts|whatsapp|reach) /) && filters.has_email === undefined && filters.has_phone === undefined;
  out.show.linkedin = has(/ linkedin /) && filters.has_linkedin === undefined && !filters.linkedin_status;
  out.show.details = has(/ (details?|profile|everything|full info|information|who is|tell me about|about) /);
  const listWord = has(/ (list|show|find|search|give|display|get|who|which|names?|fetch|see|lookup) /);
  const subject = has(/ (students?|alumni|alumnus|alumna|graduates?|people|persons?|candidates?|toppers?|everyone|anyone|passouts?|employees?|staff|interns?) /);

  // 12. what is left over may be a person's name
  const rest = s.split(" ").filter((t) => t && t !== "|" && !FILLER.has(t) && !CUE_WORDS.has(t) && !/^\d+(\.\d+)?$/.test(t) && t.length > 1);
  out.rest = rest;
  if (rest.length) {
    const wanted = rest.slice(0, 4);
    const asked = listWord || subject || out.count || out.show.details || out.show.contact || Object.keys(filters).length > 0;
    // with no search word around it, a word must be a name (or a long word one letter off a name)
    const nameLike = (t) => v.nameWords.has(t) || (t.length >= 6 && [...v.nameWords].some((w) => Math.abs(w.length - t.length) <= 1 && distance(t, w, 1) <= 1));
    const exact = !asked && !wanted.every(nameLike) ? -1 : get(`SELECT COUNT(*) AS n FROM student_summary WHERE ${wanted.map(() => "full_name LIKE ?").join(" AND ")}`, ...wanted.map((t) => `%${t}%`)).n;
    if (exact > 0) {
      filters.name = wanted;
    } else if (exact === 0) {
      const fits = (token, name) => name.some((t) => t === token || (token.length >= 3 && t.startsWith(token)) || (token.length >= 4 && distance(token, t, slack(token.length)) <= slack(token.length)));
      const ids = v.people.filter((p) => wanted.every((token) => fits(token, p.tokens))).map((p) => p.id);
      const anywhere = ids.length ? 0 : get(`SELECT COUNT(*) AS n FROM student_summary WHERE ${wanted.map(() => "search_text LIKE ?").join(" AND ")}`, ...wanted.map((t) => `%${t}%`)).n;
      if (ids.length) {
        filters.ids = ids.slice(0, 200);
        filters.ids_label = wanted.join(" ");
        notes.push(`No name is spelled “${wanted.join(" ")}”; showing the closest`);
      } else if (anywhere) {
        filters.text = [...(filters.text || []), ...wanted];
      } else {
        // Some of the words may not belong to the name at all. Keep those that are, or nearly are,
        // a word of somebody's name, and set the rest aside.
        const nameWord = (t) => v.nameWords.has(t) || (t.length >= 4 && [...v.nameWords].some((w) => Math.abs(w.length - t.length) <= 1 && distance(t, w, 1) <= 1));
        const names = wanted.filter(nameWord);
        const partial = names.length && names.length < wanted.length ? v.people.filter((p) => names.every((token) => fits(token, p.tokens))).map((p) => p.id) : [];
        if (partial.length) {
          filters.ids = partial.slice(0, 200);
          filters.ids_label = names.join(" ");
          out.setAside = wanted.filter((t) => !names.includes(t));
          notes.push(`Looked for the name “${names.join(" ")}” and set aside “${wanted.filter((t) => !names.includes(t)).join(" ")}”`);
        } else {
          out.unknown = wanted;
        }
      }
    }
  }

  // 13. a follow-up builds on the previous question
  const own = Object.keys(filters).length;
  const refers = has(/ (them|those|these|they|their|theirs|same|above|previous|earlier|among) /) || /^ (and|also|what about|how about|now|then|only|but|instead|ok now) /.test(original);
  const bare = !subject && (has(/^ (how many|which|who|what) (are|were|have|has|of|do|did|is) /) || (!own && (out.group || out.measure || out.sort || out.limit || out.show.contact || out.show.linkedin)));
  const fresh = has(/ (all students|all alumni|everyone|overall|in total|new search|start over) /);
  if (previous?.filters && !fresh && !out.unknown && (refers || bare) && !out.chat && !options.usns?.length && decided.carry !== "no") {
    const carried = { ...previous.filters };
    for (const pair of [["graduated_from", "graduated_to"], ["joined_from", "joined_to"], ["min_cgpa", "max_cgpa"], ["company", "company_like"], ["name", "ids", "ids_label"]]) {
      if (pair.some((k) => k in filters)) for (const k of pair) delete carried[k]; // a new year replaces the old range, and so on
    }
    for (const pair of [["specialization", "specialization_label"]]) {
      if (pair.some((k) => k in filters)) for (const k of pair) delete carried[k];
    }
    out.filters = { ...carried, ...filters };
    out.carried = refers ? "said" : "guessed"; // "of them" says so; a bare "how many are women?" is a guess
    if (Object.keys(carried).length) notes.push("Carried the filters over from your previous question");
    if (!out.group && !out.measure && !out.sort && previous.sort && !own) out.sort = previous.sort;
  }

  // a file attached to the question listed these USNs: the search is about those students
  if (options.usns?.length && !out.chat) out.filters.usn_list = options.usns;
  const anything = Object.keys(out.filters).length > 0;
  if (out.unknown && decided.ignore === "yes") {
    notes.push(`Left out “${out.unknown.join(" ")}”, as you chose`);
    delete out.unknown;
  }
  if (out.unknown && anything) {
    notes.push(`Set aside “${out.unknown.join(" ")}”: nothing in the data matches it`);
    out.setAside = out.unknown;
    delete out.unknown;
  }
  for (const first of decided.drop || []) {
    const group = FILTER_GROUPS.find((g) => g[0] === first);
    if (!group) continue;
    const left = conditions({ filters: Object.fromEntries(group.filter((k) => k in out.filters).map((k) => [k, out.filters[k]])) }).chips.join(" · ");
    if (left) notes.push(`Left out “${left}”, as you chose`);
    for (const k of group) delete out.filters[k];
  }
  if (explaining) out.chat = true;
  out.search = !out.chat && (anything || Boolean(decided.drop?.length) || decided.ignore === "yes" || Boolean(out.group) || Boolean(out.measure) || out.ranked === true || (subject && (listWord || out.count)) || (Boolean(out.unknown) && (listWord || out.show.details || out.show.contact)));
  if (out.unknown && out.search) notes.push(`Nothing in the data matches “${out.unknown.join(" ")}”`);
  return out;
}

// ---------------------------------------------------------------- running it

// The filters that belong together. A search that finds nothing is tried again without each of these in turn.
const FILTER_GROUPS = [
  ["status"], ["gender"], ["level"], ["school"], ["program"], ["specialization", "specialization_label"],
  ["joined_from", "joined_to"], ["graduated_from", "graduated_to"], ["min_cgpa", "max_cgpa"], ["company", "company_like"],
  ["has_company"], ["has_linkedin"], ["linkedin_status"], ["has_phone"], ["has_email"], ["has_cgpa"], ["early_exit"], ["review"],
  ["usn"], ["name", "ids", "ids_label"], ["text"], ["usn_list"],
];

const STATUS_TEXT = { graduated: "Graduated", current: "Current student", unknown: "Status unknown" };
const span = (from, to) => (from !== undefined && to !== undefined ? (from === to ? `${from}` : `${from}–${to}`) : from !== undefined ? `${from} or later` : `${to} or earlier`);

// The conditions for a reading, as SQL pieces with their values, plus the labels shown on the page.
function conditions(reading) {
  const v = loadVocabulary();
  const f = reading.filters;
  const where = [];
  const params = [];
  const chips = [];
  const add = (sql, values = [], chip = null) => {
    where.push(sql);
    params.push(...values);
    if (chip) chips.push(chip);
  };
  const marks = (list) => list.map(() => "?").join(", ");

  if (f.status) add(`s.status IN (${marks(f.status)})`, f.status, f.status.map((x) => STATUS_TEXT[x]).join(" or "));
  if (f.gender) add("s.gender = ?", [f.gender], f.gender);
  if (f.level) add(`s.level IN (${marks(f.level)})`, f.level, `Level: ${f.level.join(", ")}`);
  if (f.school) add(`s.school_code IN (${marks(f.school)})`, f.school, `School: ${f.school.map((c) => v.schoolName.get(c) || c).join(", ")}`);
  if (f.program) add(`s.program_id IN (${marks(f.program)})`, f.program, `Program: ${[...new Set(f.program.map((id) => v.programName.get(id)))].join(", ")}`);
  if (f.specialization) {
    const label = f.specialization_label?.join(", ") || f.specialization[0];
    add(`s.specialization IN (${marks(f.specialization)})`, f.specialization, `Specialization: ${label}${f.specialization.length > 1 ? ` (${f.specialization.length} spellings)` : ""}`);
  }
  if (f.joined_from !== undefined || f.joined_to !== undefined) {
    if (f.joined_from !== undefined) add("s.admission_year >= ?", [f.joined_from]);
    if (f.joined_to !== undefined) add("s.admission_year <= ?", [f.joined_to]);
    chips.push(`Joined: ${span(f.joined_from, f.joined_to)}`);
  }
  if (f.graduated_from !== undefined || f.graduated_to !== undefined) {
    if (f.graduated_from !== undefined) add("s.graduation_year >= ?", [f.graduated_from]);
    if (f.graduated_to !== undefined) add("s.graduation_year <= ?", [f.graduated_to]);
    chips.push(`Graduated: ${span(f.graduated_from, f.graduated_to)}`);
  }
  if (f.min_cgpa !== undefined) add("s.cgpa >= ?", [f.min_cgpa], `CGPA ${f.min_cgpa} or more`);
  if (f.max_cgpa !== undefined) add("s.cgpa <= ?", [f.max_cgpa], `CGPA ${f.max_cgpa} or less`);
  if (f.company) add(`EXISTS (SELECT 1 FROM employment e WHERE e.student_id = s.student_id AND e.company IN (${marks(f.company)}))`, f.company, `Company: ${f.company.slice(0, 3).join(", ")}${f.company.length > 3 ? ` and ${f.company.length - 3} more` : ""}`);
  if (f.company_like) add("EXISTS (SELECT 1 FROM employment e WHERE e.student_id = s.student_id AND e.company LIKE ?)", [`%${f.company_like}%`], `Company like “${f.company_like}”`);
  if (f.has_company !== undefined) add(f.has_company ? "s.company IS NOT NULL" : "s.company IS NULL", [], f.has_company ? "Employer known" : "Employer not known");
  if (f.has_linkedin !== undefined) add(f.has_linkedin ? "s.linkedin_url IS NOT NULL" : "s.linkedin_url IS NULL", [], f.has_linkedin ? "Has LinkedIn" : "No LinkedIn");
  if (f.linkedin_status) add("s.linkedin_status = ?", [f.linkedin_status], `LinkedIn ${f.linkedin_status}`);
  if (f.has_phone !== undefined) add(f.has_phone ? "s.phone IS NOT NULL" : "s.phone IS NULL", [], f.has_phone ? "Has phone" : "No phone");
  if (f.has_email !== undefined) add(f.has_email ? "s.email IS NOT NULL" : "s.email IS NULL", [], f.has_email ? "Has email" : "No email");
  if (f.has_cgpa !== undefined) add(f.has_cgpa ? "s.cgpa IS NOT NULL" : "s.cgpa IS NULL", [], f.has_cgpa ? "CGPA recorded" : "No CGPA recorded");
  if (f.early_exit) add("s.early_exit = 1", [], "Early exit");
  if (f.review) add("s.review_count > 0", [], "Needs review");
  if (f.usn) add("s.usn LIKE ?", [`${f.usn}%`], `USN: ${f.usn}`);
  if (f.usn_list) add(`s.usn IN (${marks(f.usn_list)})`, f.usn_list, `The ${f.usn_list.length} USNs in the file`);
  if (f.name) add(f.name.map(() => "s.full_name LIKE ?").join(" AND "), f.name.map((t) => `%${t}%`), `Name: ${f.name.join(" ")}`);
  if (f.ids) add(`s.student_id IN (${marks(f.ids)})`, f.ids, f.ids_label ? `Name like “${f.ids_label}”` : "Closest names");
  if (f.text) add(f.text.map(() => "s.search_text LIKE ?").join(" AND "), f.text.map((t) => `%${String(t).toLowerCase()}%`), `Contains: ${f.text.join(" ")}`);
  if (reading.unknown) add("0", [], `“${reading.unknown.join(" ")}” (no match)`);
  return { where, params, chips };
}

// The statement as text, with its values written in, for showing on the page.
function readable(sql, params) {
  let i = 0;
  const text = sql.replace(/\?/g, () => {
    const value = params[i++];
    return typeof value === "number" ? String(value) : `'${String(value).replace(/'/g, "''")}'`;
  });
  return text.replace(/IN \(((?:(?:\d+|'[^']*'), ){12})(?:(?:\d+|'[^']*')(?:, )?)+\)/g, "IN ($1…)"); // a long list of ids or USNs is not worth reading
}

const GROUPS = {
  school: { column: "s.school_code", title: "School", many: "schools" },
  program: { column: "s.program", title: "Program", many: "programs" },
  specialization: { column: "s.specialization", title: "Specialization", many: "specializations" },
  level: { column: "s.level", title: "Level", many: "levels" },
  gender: { column: "s.gender", title: "Gender", many: "genders" },
  status: { column: "s.status", title: "Status", many: "statuses" },
  joined_year: { column: "s.admission_year", title: "Joined", many: "joining years" },
  graduation_year: { column: "s.graduation_year", title: "Graduated", many: "graduation years" },
  company: { column: "e.company", title: "Company", many: "companies" },
};
const MEASURES = {
  average: { sql: "ROUND(AVG(s.cgpa), 2)", title: "Average CGPA" },
  highest: { sql: "MAX(s.cgpa)", title: "Highest CGPA" },
  lowest: { sql: "MIN(s.cgpa)", title: "Lowest CGPA" },
};

// Runs a reading and returns { page, context }: what the page shows and what the model is told.
export function runSearch(reading, options = {}) {
  reading.notes ||= [];
  reading.show ||= {};
  reading.filters ||= {};
  const v = loadVocabulary();
  const { where, params, chips } = conditions(reading);
  const started = performance.now();
  const whereSql = where.length ? `WHERE ${where.join("\n  AND ")}` : "";
  const page = { understood: chips.length ? chips : ["All students"], notes: reading.notes, columns: [], rows: [], total: 0, kind: "list" };
  const lines = [];
  let sql;
  let values = params;

  if (reading.group) {
    const g = GROUPS[reading.group];
    const m = MEASURES[reading.measure];
    const from = reading.group === "company" ? "employment e JOIN student_summary s ON s.student_id = e.student_id" : "student_summary s";
    const counted = reading.group === "company" ? "COUNT(DISTINCT s.student_id)" : "COUNT(*)";
    const split = reading.split === "gender" ? ", SUM(s.gender = 'Male') AS male, SUM(s.gender = 'Female') AS female" : "";
    sql = `SELECT ${g.column} AS grp, ${counted} AS students${split}${m ? `, ${m.sql} AS value` : ""}\nFROM ${from}\n${whereSql}\nGROUP BY ${g.column}\nORDER BY ${m ? `(value IS NULL), value ${reading.measure === "lowest" ? "ASC" : "DESC"}` : /year/.test(reading.group) ? "grp" : "students DESC"}\nLIMIT ${Math.min(Math.max(reading.limit || 60, 1), 60)}`;
    const rows = all(sql, ...values);
    const label = (x) => (x === null ? "(not recorded)" : reading.group === "school" ? `${x} · ${v.schoolName.get(x) || ""}` : reading.group === "status" ? STATUS_TEXT[x] : String(x));
    page.kind = "groups";
    page.columns = [g.title, "Students", ...(split ? ["Male", "Female"] : []), ...(m ? [m.title] : [])];
    page.rows = rows.map((r) => [label(r.grp), r.students.toLocaleString("en-IN"), ...(split ? [r.male ?? 0, r.female ?? 0] : []), ...(m ? [r.value ?? "–"] : [])]);
    page.total = rows.length;
    const what = g.title.toLowerCase();
    page.headline = `${rows.length} ${rows.length === 1 ? "group" : "groups"} by ${what}`;
    const first = rows.slice(0, ROWS_FOR_MODEL).map((r) => {
      const size = `${r.students} ${r.students === 1 ? "student" : "students"}`;
      return `${label(r.grp)}: ${m ? `${m.title.toLowerCase()} ${r.value ?? "not recorded"} (${size})` : size}${split ? ` (${r.male ?? 0} male, ${r.female ?? 0} female)` : ""}`;
    });
    const named = rows.filter((r) => r.grp !== null);
    const count = (r) => `**${r.students.toLocaleString("en-IN")}** ${r.students === 1 ? "student" : "students"}${split ? ` (${r.male ?? 0} male, ${r.female ?? 0} female)` : ""}`;
    if (!named.length) {
      page.answer = "Nothing matched this search.";
    } else if (m) {
      const top = named.find((r) => r.value !== null);
      page.answer = top
        ? `Across ${named.length} ${g.many}, the ${reading.measure === "lowest" ? "lowest" : "highest"}${reading.measure === "average" ? " average" : ""} CGPA is **${top.value}**, for **${label(top.grp)}** (${top.students} ${top.students === 1 ? "student" : "students"}).`
        : `None of the ${named.length} ${g.many} has a CGPA recorded.`;
    } else {
      const largest = named.reduce((a, b) => (b.students > a.students ? b : a));
      page.answer = named.length === 1 ? `Only one of the ${g.many} matches: **${label(largest.grp)}**, with ${count(largest)}.` : `**${named.length} ${g.many}**. The largest is **${label(largest.grp)}** with ${count(largest)}.`;
    }
    const ordered = m ? `ordered by ${m.title.toLowerCase()}` : /year/.test(reading.group) ? "in year order" : "largest first";
    lines.push(rows.length ? `Found: ${rows.length} groups by ${what}, ${ordered}. ${rows.length > first.length ? `The first ${first.length}` : "They are"}: ${first.join("; ")}.` : "Found: nothing matched this search.");
  } else if (reading.measure && !reading.ranked && !/ who | which /.test(` ${reading.asked || ""} `)) {
    sql = `SELECT COUNT(*) AS students, COUNT(s.cgpa) AS with_cgpa, ROUND(AVG(s.cgpa), 2) AS average, MAX(s.cgpa) AS highest, MIN(s.cgpa) AS lowest\nFROM student_summary s\n${whereSql}`;
    const r = get(sql, ...values);
    page.kind = "value";
    page.columns = ["Students", "With a CGPA", "Average CGPA", "Highest", "Lowest"];
    page.rows = [[r.students.toLocaleString("en-IN"), r.with_cgpa.toLocaleString("en-IN"), r.average ?? "–", r.highest ?? "–", r.lowest ?? "–"]];
    page.total = r.students;
    const asked = MEASURES[reading.measure].title;
    page.headline = r.with_cgpa ? `${asked} ${r[reading.measure]}` : "No CGPA recorded";
    const others = [["average", r.average], ["highest", r.highest], ["lowest", r.lowest]].filter(([name]) => name !== reading.measure).map(([name, value]) => `the ${name} is ${value}`).join(" and ");
    page.answer = !r.students
      ? "Nothing matched this search."
      : !r.with_cgpa
        ? `**${r.students.toLocaleString("en-IN")}** people match, but none of them has a CGPA recorded.`
        : `The **${asked.replace("CGPA", "").trim().toLowerCase()} CGPA is ${r[reading.measure]}**, from the ${r.with_cgpa.toLocaleString("en-IN")} people who have a CGPA recorded (${r.students.toLocaleString("en-IN")} match). For comparison, ${others}.`;
    lines.push(
      !r.students
        ? "Found: nothing matched this search."
        : !r.with_cgpa
          ? `Found: ${r.students} students match, but none of them has a CGPA recorded.`
          : `Found: the ${asked.toLowerCase()} is ${r[reading.measure]}. It is based on the ${r.with_cgpa} students who have a CGPA recorded, out of ${r.students} who match. (Average ${r.average}, highest ${r.highest}, lowest ${r.lowest}.)`
    );
  } else {
    const byCgpa = reading.sort?.by === "cgpa" || reading.ranked || Boolean(reading.measure);
    const order = byCgpa
      ? `(s.cgpa IS NULL), s.cgpa ${reading.measure === "lowest" || (reading.sort?.by === "cgpa" && !reading.sort.desc) ? "ASC" : "DESC"}, s.full_name COLLATE NOCASE`
      : reading.sort?.by === "joined"
        ? `(s.admission_year IS NULL), s.admission_year ${reading.sort.desc ? "DESC" : "ASC"}, s.full_name COLLATE NOCASE`
        : reading.sort?.by === "graduated"
          ? `(s.graduation_year IS NULL), s.graduation_year ${reading.sort.desc ? "DESC" : "ASC"}, s.full_name COLLATE NOCASE`
          : `s.full_name COLLATE NOCASE ${reading.sort?.desc ? "DESC" : "ASC"}`;
    const asked = reading.limit || (reading.measure ? 5 : reading.ranked ? 10 : DEFAULT_ROWS);
    const limit = Math.min(Math.max(Number(options.rows) || asked, 1), MAX_ROWS);
    const total = get(`SELECT COUNT(*) AS n FROM student_summary s ${whereSql}`, ...params).n;
    sql = `SELECT s.student_id, s.full_name, s.usn, s.program, s.school_code, s.specialization, s.level, s.status, s.gender, s.admission_year, s.graduation_year, s.cgpa, s.company, s.email, s.phone, s.linkedin_url\nFROM student_summary s\n${whereSql}\nORDER BY ${order}\nLIMIT ${limit}`;
    const rows = all(sql, ...values);
    const f = reading.filters;

    // Every column is there; "show" is what is worth seeing for this question. A column that says
    // the same thing on every row because of a filter is left out, and contact details appear only
    // when the question asked for them. The side panel lets the person switch any of them on.
    const oneYear = (a, b) => a !== undefined && a === b;
    const columns = [
      { title: "Name", value: (r) => r.full_name, show: true },
      { title: "USN", value: (r) => r.usn, show: true },
      { title: "Program", value: (r) => r.program, show: !(f.program && new Set(rows.map((r) => r.program)).size <= 1) },
      { title: "School", value: (r) => r.school_code, show: false },
      { title: "Specialization", value: (r) => r.specialization, show: Boolean(f.specialization) },
      { title: "Level", value: (r) => r.level, show: false },
      { title: "Status", value: (r) => STATUS_TEXT[r.status]?.replace(" student", "").replace("Status unknown", "Unknown"), show: f.status?.length !== 1 },
      { title: "Gender", value: (r) => r.gender, show: false },
      { title: "Joined", value: (r) => r.admission_year, show: !oneYear(f.joined_from, f.joined_to) && (f.joined_from !== undefined || f.joined_to !== undefined || rows.every((r) => r.graduation_year === null)) },
      { title: "Graduated", value: (r) => r.graduation_year, show: !oneYear(f.graduated_from, f.graduated_to) && rows.some((r) => r.graduation_year !== null) },
      { title: "CGPA", value: (r) => r.cgpa, show: byCgpa || f.min_cgpa !== undefined || f.max_cgpa !== undefined },
      { title: "Company", value: (r) => r.company, show: Boolean(f.company || f.company_like || f.has_company) || rows.some((r) => r.company) },
      { title: "Email", value: (r) => r.email, show: Boolean(reading.show.contact), personal: true },
      { title: "Phone", value: (r) => r.phone, show: Boolean(reading.show.contact), personal: true },
      { title: "LinkedIn", value: (r) => r.linkedin_url, show: Boolean(reading.show.linkedin), personal: true },
    ];
    page.table = {
      columns: columns.map((c) => ({ title: c.title, show: Boolean(c.show), personal: Boolean(c.personal) })),
      rows: rows.map((r) => columns.map((c) => c.value(r) ?? "–")),
    };
    page.total = total;
    page.shown = rows.length;
    const people = `${total.toLocaleString("en-IN")} ${total === 1 ? "person" : "people"}`;
    page.headline = `${total.toLocaleString("en-IN")} ${total === 1 ? "match" : "matches"}`;
    const lowest = reading.measure === "lowest" || (reading.sort?.by === "cgpa" && !reading.sort.desc);
    if (!total) {
      // say why, when the reason is known (an unknown company or name)
      const why = reading.notes.filter((note) => /^(No company|Nothing in the data)/.test(note)).slice(0, 1);
      page.answer = ["Nobody matches this search.", ...why.map((note) => `${note}.`)].join(" ");
    } else if (byCgpa) {
      const top = rows[0];
      page.answer = top.cgpa === null
        ? `**${people}** match, but none of them has a CGPA recorded.`
        : `The ${lowest ? "lowest" : "highest"} CGPA is **${top.cgpa}**, held by **${top.full_name}**${total > 1 ? `, out of ${people} who match` : ""}.`;
    } else if (total === 1) {
      const p = rows[0];
      const about = [p.program, STATUS_TEXT[p.status], p.graduation_year && `graduated ${p.graduation_year}`, p.company && `works at ${p.company}`].filter(Boolean).join(", ");
      const contact = reading.show.contact ? ` Email: ${p.email ?? "not recorded"}. Phone: ${p.phone ?? "not recorded"}.` : "";
      const link = reading.show.linkedin ? ` LinkedIn: ${p.linkedin_url ?? "not recorded"}.` : "";
      page.answer = `**${p.full_name}** (${p.usn}): ${about}.${contact}${link}`;
    } else {
      page.answer = `**${people}** match this search.`;
    }
    if (!total) {
      lines.push("Found: nothing matched this search.");
    } else if (total <= ROWS_FOR_MODEL || byCgpa || reading.limit) {
      // a handful of people, or a ranking: the model may name them
      const named = rows.slice(0, ROWS_FOR_MODEL).map((r) => {
        const bits = [r.program, byCgpa && r.cgpa && `CGPA ${r.cgpa}`, (f.company || f.company_like) && r.company && `works at ${r.company}`];
        if (reading.show.contact) bits.push(r.email && `email ${r.email}`, r.phone && `phone ${r.phone}`);
        if (reading.show.linkedin) bits.push(r.linkedin_url && `LinkedIn ${r.linkedin_url}`);
        return `${r.full_name} (${bits.filter(Boolean).join(", ")})`;
      });
      lines.push(`Found: ${people}. ${total > named.length ? `The first ${named.length}${byCgpa ? " by CGPA" : ""}` : total === 1 ? "That is" : "They are"}: ${named.join("; ")}.`);
    } else {
      lines.push(`Found: ${people}. The page lists them in a table.`);
    }
    // exactly one person: the whole record, for the side panel. Contact details reach the model
    // only when the question asked for them.
    if (total === 1) {
      page.record = personDetails(rows[0].student_id);
      const tellable = page.record.fields.filter((field) => !field.personal || reading.show.contact || reading.show.linkedin || reading.show.details);
      lines.push(`Details: ${tellable.map((field) => `${field.label}: ${field.value}`).join("; ")}.`);
    }
  }

  page.sql = readable(sql, values);
  page.ms = Math.round(performance.now() - started);
  // What the model is told: the search and its answer in a few plain lines. The answer is worked
  // out here, not by the model, which misread longer blocks in testing.
  const worthSaying = reading.notes.filter((note) => !note.startsWith("Read ")); // spelling fixes need no comment
  if (!page.table) page.table = { columns: page.columns.map((title) => ({ title, show: true, personal: false })), rows: page.rows };
  delete page.columns;
  delete page.rows;
  const context = ["[Result]", `Search: ${page.understood.join("; ")}`, ...lines, ...(worthSaying.length ? [`Notes: ${worthSaying.join(". ")}.`] : [])].join("\n");
  return { page, context };
}

function personDetails(id) {
  const s = get(
    `SELECT s.full_name, s.usn, s.gender, s.specialization, s.previous_degree, s.admission_year, s.status,
            p.name AS program, p.school
     FROM students s LEFT JOIN programs p ON p.id = s.program_id WHERE s.id = ?`,
    id
  );
  const fields = [];
  const put = (label, value, personal = false) => value !== null && value !== undefined && value !== "" && fields.push({ label, value: String(value), personal });
  put("Program", s.program);
  put("School", s.school);
  put("Specialization", s.specialization);
  put("Status", STATUS_TEXT[s.status]);
  put("Joined", s.admission_year);
  put("Gender", s.gender);
  for (const g of all("SELECT graduation_year, degree, cgpa, rank_award FROM graduations WHERE student_id = ? ORDER BY graduation_year", id)) {
    put(`Graduated ${g.graduation_year}`, [g.degree, g.cgpa && `CGPA ${g.cgpa}`, g.rank_award].filter(Boolean).join(", ") || "yes");
  }
  const CONTACT = { phone: "Phone", personal_email: "Personal email", college_email: "College email", alumni_email: "Alumni email" };
  for (const c of all("SELECT type, value FROM contacts WHERE student_id = ? ORDER BY type, is_primary DESC", id)) put(CONTACT[c.type], c.value, true);
  for (const e of all("SELECT company, role, kind FROM employment WHERE student_id = ? ORDER BY id", id)) put("Work", [e.company, e.role].filter(Boolean).join(", "));
  const link = get("SELECT url, status FROM linkedin_profiles WHERE student_id = ? AND is_preferred = 1", id);
  if (link?.url) put("LinkedIn", `${link.url} (${link.status})`, true);
  return { name: s.full_name, usn: s.usn, fields };
}

// The small version of a result that goes into the chat (and is stored with it): the answer,
// how the question was read, and the first few rows of the columns worth showing.
export function preview(page) {
  const visible = page.table.columns.map((c, i) => (c.show ? i : -1)).filter((i) => i >= 0).slice(0, PREVIEW_COLUMNS);
  const fits = page.kind === "list" ? PREVIEW_ROWS : 8; // a breakdown is short lines, so a few more fit
  return {
    understood: page.understood,
    notes: page.notes,
    headline: page.headline,
    answer: page.answer,
    kind: page.kind,
    total: page.total,
    ms: page.ms,
    suggestions: page.suggestions || [],
    tried: page.tried,
    state: page.suggestions?.length ? page.state : undefined,
    columns: visible.map((i) => page.table.columns[i].title),
    rows: page.table.rows.slice(0, fits).map((row) => visible.map((i) => row[i])),
    more: page.table.rows.length > fits || (page.kind === "list" && page.total > fits),
  };
}

// What is needed to run the same search again later (the side panel does this).
const KEEP = ["filters", "group", "measure", "sort", "limit", "show", "count", "ranked", "split", "unknown", "notes", "asked"];
const keep = (reading) => Object.fromEntries(KEEP.filter((k) => reading[k] !== undefined && reading[k] !== null).map((k) => [k, reading[k]]));

// Interprets and runs in one go. Returns null when the message is not a search.
const countOf = (reading) => {
  const { where, params } = conditions(reading);
  return get(`SELECT COUNT(*) AS n FROM student_summary s ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`, ...params).n;
};
const peopleText = (n) => `${n.toLocaleString("en-IN")} ${n === 1 ? "person" : "people"}`;
const lowerFirst = (text) => text.charAt(0).toLowerCase() + text.slice(1);

// Words from the data, and from people's names, that an unknown word might have been meant as.
function nearWords(token) {
  const v = loadVocabulary();
  if (token.length < 4) return [];
  const max = token.length <= 5 ? 1 : 2;
  const found = [];
  for (const word of new Set([...v.known.filter((w) => !v.ownWords.has(w)), ...v.nameWords])) {
    if (word === token || Math.abs(word.length - token.length) > max) continue;
    const d = distance(token, word, max);
    if (d <= max) found.push({ word, d });
  }
  return found.sort((a, b) => a.d - b.d || b.word.length - a.word.length).slice(0, 4).map((f) => f.word);
}

// Interprets a question and runs it. Returns
//   null                          the message is not a search
//   { clarify: { text, options, state } }   the question can be read more than one way, and more
//                                 than one way finds people: the person is asked which is meant
//   { page, context, remember, reading }    the answer
// Nothing is assumed silently: each possible reading is checked against the data first. A reading
// that finds nobody is dropped (and the page says so); what remains open is put to the person.
// `options.decided` holds the choices already made for this question.
export function answerFromDatabase(question, previous = null, options = {}) {
  const decided = { ...(options.decided || {}) };
  const preferred = previous?.preferred || {}; // what the person chose earlier in this chat
  const read = (extra = {}) => interpret(question, previous, { ...options, decided: { ...decided, ...extra } });
  const state = () => ({ question, decided: { ...decided }, before: previous, usns: options.usns || [] });
  let reading = read();
  if (!reading.search) return null;

  // How much the reading rests on. It is weak when the question only counts as a search because
  // a word was "corrected" into one the reader knows, or because some word half-matched a name,
  // with nothing else in it about the data. The caller then asks the meaning model whether this
  // is a question for the database at all.
  const FIRM = (r) => Object.keys(r.filters).some((k) => !["name", "ids", "ids_label", "text"].includes(k)) || Boolean(r.group || r.measure || r.ranked);
  const asTyped = interpret(question, previous, { ...options, decided, noSpelling: true });
  // (a name on its own, even misspelt, is not weak: only a name found by throwing other words away is)
  const weak = !asTyped.search || (!FIRM(reading) && Boolean(reading.setAside || reading.unknown));

  const settled = []; // what was decided by checking the data, for the notes
  for (let round = 0; round < 8 && reading.doubts.length; round++) {
    const doubt = reading.doubts[0];
    const scored = doubt.options.map((option) => {
      const tried = read({ [doubt.key]: option.id });
      return { ...option, count: tried.search ? countOf(tried) : 0 };
    });
    const live = scored.filter((option) => option.count > 0);
    const earlier = live.find((option) => option.id === preferred[doubt.key]);
    let chosen;
    if (earlier) {
      chosen = earlier;
      settled.push(`Read “${doubt.text}” as ${lowerFirst(earlier.label)}, as you chose earlier in this chat`);
    } else if (live.length > 1) {
      return {
        weak,
        clarify: {
          text: doubt.ask,
          options: live.map((option) => ({ label: option.label, detail: peopleText(option.count), decide: { [doubt.key]: option.id } })),
          state: state(),
        },
      };
    } else {
      chosen = live[0] || scored[0];
      if (live.length === 1 && scored.length > 1) settled.push(`Read “${doubt.text}” as ${lowerFirst(chosen.label)}: read any other way, nobody matches`);
    }
    decided[doubt.key] = chosen.id;
    reading = read();
  }

  // A word that fits nothing may be a misspelling the first pass could not place. If the data has
  // words close to it that lead somewhere, that is a guess: the person chooses.
  const stray = reading.unknown || reading.setAside || [];
  if (stray.length && decided.ignore !== "yes" && !options.noGuessing) {
    for (const token of stray) {
      const choices = nearWords(token)
        .map((word) => {
          const tried = read({ [`word:${token}`]: word });
          return { word, count: tried.search && !tried.unknown ? countOf(tried) : 0 };
        })
        .filter((c) => c.count > 0);
      if (!choices.length) continue;
      const without = reading.unknown ? read({ ignore: "yes" }) : reading;
      const rest = without.search ? countOf(without) : 0;
      return {
        weak,
        clarify: {
          text: `Nothing in the data is called “${token}”. Did you mean one of these?`,
          options: [
            ...choices.map((c) => ({ label: `“${c.word}”`, detail: peopleText(c.count), decide: { [`word:${token}`]: c.word } })),
            ...(rest > 0 ? [{ label: `Leave “${token}” out of the search`, detail: peopleText(rest), decide: { ignore: "yes", [`word:${token}`]: "" } }] : []),
          ],
          state: state(),
        },
      };
    }
  }

  reading.asked = words(question).join(" ");
  reading.notes.push(...settled);
  if (reading.filters.usn_list) {
    const list = reading.filters.usn_list;
    const known = get(`SELECT COUNT(*) AS n FROM student_summary WHERE usn IN (${list.map(() => "?").join(", ")})`, ...list).n;
    if (known < list.length) reading.notes.push(`${list.length - known} of the ${list.length} USNs in the file ${list.length - known === 1 ? "is" : "are"} not in the database`);
  }
  const { page, context } = runSearch(reading, options);

  // Other ways to take the question, offered under the answer rather than chosen for the person.
  const suggestions = [];
  const nothing = page.kind === "groups" ? page.table.rows.length === 0 : page.total === 0;
  if (nothing) {
    // which single part of the question is it that nobody fits?
    const tries = [];
    for (const group of FILTER_GROUPS) {
      if (!group.some((k) => k in reading.filters)) continue;
      const drop = [...(decided.drop || []), group[0]];
      const without = read({ drop });
      const count = without.search ? countOf(without) : 0;
      const label = conditions({ filters: Object.fromEntries(group.filter((k) => k in reading.filters).map((k) => [k, reading.filters[k]])) }).chips.join(" · ");
      tries.push({ label, count, drop });
    }
    if (reading.unknown) {
      const without = read({ ignore: "yes" });
      const count = without.search ? countOf(without) : 0;
      if (count > 0) suggestions.push({ label: `Leave out “${reading.unknown.join(" ")}”`, detail: peopleText(count), decide: { ignore: "yes" } });
    }
    // the smallest change first: the part whose removal leaves the fewest people is the likeliest culprit
    for (const t of tries.filter((t) => t.count > 0).sort((a, b) => a.count - b.count).slice(0, 4)) {
      suggestions.push({ label: `Search without “${t.label}”`, detail: peopleText(t.count), decide: { drop: t.drop } });
    }
    let variations = tries.length;
    // no single part is the problem: try leaving out two together
    if (!tries.some((t) => t.count > 0) && tries.length > 2) {
      const pairs = [];
      for (let i = 0; i < tries.length; i++) {
        for (let j = i + 1; j < tries.length; j++) {
          const drop = [...new Set([...tries[i].drop, ...tries[j].drop])];
          const without = read({ drop });
          variations++;
          const count = without.search ? countOf(without) : 0;
          if (count > 0) pairs.push({ label: `${tries[i].label}” and “${tries[j].label}`, count, drop });
        }
      }
      for (const t of pairs.sort((a, b) => a.count - b.count).slice(0, 4)) {
        suggestions.push({ label: `Search without “${t.label}”`, detail: peopleText(t.count), decide: { drop: t.drop } });
      }
    }
    if (variations > 1) page.tried = `Nothing matched, so the search was tried ${variations} more ways, each with part of it left out`;
  }
  if (reading.carried === "guessed") {
    const fresh = read({ carry: "no" });
    const count = fresh.search ? countOf(fresh) : 0;
    if (count > 0) suggestions.push({ label: "Treat this as a new search, not a follow-up", detail: peopleText(count), decide: { carry: "no" } });
  }
  page.suggestions = suggestions;
  page.state = state();

  // what a follow-up question needs to remember about this one, including the choices the person made
  const chosen = Object.fromEntries(Object.entries(decided).filter(([k]) => k === "year" || k.startsWith("phrase:") || k.startsWith("word:")));
  const remember = { filters: reading.filters, sort: reading.sort, preferred: { ...preferred, ...chosen } };
  return { page, context, remember, reading: keep(reading), weak, stray, state: state() };
}

// A quick look at a message that is not a search: whether it asked for writing or explaining
// (then it is not for the database), and the words in it the reader could not place.
export function glance(question, previous = null) {
  const reading = interpret(question, previous, {});
  return { chat: Boolean(reading.chat), rest: reading.rest || [] };
}
