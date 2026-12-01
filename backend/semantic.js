// Matching by meaning, for words the reader cannot place by spelling.
//
// A small sentence-embedding model (all-MiniLM, a bidirectional model of the BERT family, run by
// Ollama) turns a phrase into a list of numbers; phrases that mean similar things get similar
// numbers. So "lawyers" lands near the School of Law and "jobless" near "unplaced", although no
// letters match. The reader uses this only to SUGGEST: whatever it finds is put to the person as a
// question, never applied on its own, because closeness in meaning is still a guess.
//
// Measured on this machine (see the figures printed by the evaluation script): one phrase takes a
// few hundredths of a second, so it adds nothing noticeable to an answer.

import { DatabaseSync } from "node:sqlite";
import { DB_PATH } from "./db.js";
import { words } from "./ask.js";
import { clean, createLogger } from "./logger.js";

const log = createLogger("semantic");
const OLLAMA_URL = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
export const EMBED_MODEL = process.env.EMBED_MODEL || "all-minilm";
// How alike two phrases must be (1 = same meaning, 0 = unrelated) before one is offered for the
// other. Chosen from the evaluation: below this, wrong matches start to appear.
export const ALIKE = Number(process.env.SEMANTIC_ALIKE) || 0.5;

export async function embed(texts) {
  const res = await fetch(`${OLLAMA_URL}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: EMBED_MODEL, input: texts, keep_alive: -1 }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `embedding model returned ${res.status}`);
  return (await res.json()).embeddings.map((vector) => {
    const length = Math.hypot(...vector) || 1;
    return Float32Array.from(vector, (x) => x / length);
  });
}
export const alike = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
};

// Ideas the reader already understands, with other ways people say them. `say` is the wording
// the reader is given in place of the person's word when they pick this meaning.
const IDEAS = [
  { say: "alumni", title: "Alumni (graduated)", like: ["alumni", "graduates", "former students", "ex students", "passed out students", "old students"] },
  { say: "current", title: "Current students", like: ["current students", "students still studying", "enrolled now", "present students", "ongoing students"] },
  { say: "female", title: "Women", like: ["women", "girls", "ladies", "female students"] },
  { say: "male", title: "Men", like: ["men", "boys", "gentlemen", "male students"] },
  { say: "placed", title: "People with a known employer", like: ["has a job", "employed", "working somewhere", "got hired", "placed in a company", "recruited"] },
  { say: "unplaced", title: "People with no employer recorded", like: ["jobless", "unemployed", "without a job", "not working", "not placed", "no job yet"] },
  { say: "toppers", title: "Highest CGPA first", like: ["toppers", "best students", "highest marks", "top rankers", "brightest students", "best performers"] },
  { say: "without linkedin", title: "People with no LinkedIn", like: ["no linkedin profile", "not on linkedin", "linkedin missing"] },
  { say: "early exit", title: "People who left early", like: ["dropouts", "left the course early", "discontinued", "quit the program"] },
];
// What each school is about, in words people use for its students. The names alone are not
// enough for the model: "School of Law" is near "law" but not near "advocates".
const SCHOOL_WORDS = {
  SOCSE: ["computer science", "programmers", "coders", "software developers", "software engineers", "computing students", "techies", "IT students"],
  SOB: ["business", "management students", "commerce", "entrepreneurs", "future managers", "business administration"],
  SODI: ["design", "designers", "product and user experience design", "creative design students"],
  SOEPP: ["economics", "economists", "public policy", "economics students"],
  SOFMCA: ["film", "media", "filmmakers", "journalists", "cinema and media students", "creative arts"],
  SOL: ["law", "lawyers", "legal studies", "advocates", "attorneys", "law students"],
  SOLAS: ["liberal arts", "humanities", "psychology and social sciences", "arts and sciences students"],
};

let index = null; // { version, entries: [{ say, title, kind, vectors }] }

// The phrases a word can be matched to: every school, program and specialization in the data,
// plus the ideas above. Built once, and again after the data is imported afresh.
async function loadIndex() {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const version = `${db.prepare("SELECT COUNT(*) AS n FROM student_summary").get().n}:${db.prepare("SELECT COUNT(DISTINCT specialization) AS n FROM student_summary").get().n}`;
  if (index?.version === version) {
    db.close();
    return index;
  }
  const started = Date.now();
  const entries = IDEAS.map((idea) => ({ ...idea, kind: "idea" }));
  for (const s of db.prepare("SELECT school_code AS code, MAX(school) AS name FROM programs WHERE school_code IS NOT NULL GROUP BY school_code").all()) {
    entries.push({ say: words(s.name).join(" "), title: s.name, kind: "school", like: [s.name, s.name.replace(/^School of /i, ""), ...(SCHOOL_WORDS[s.code] || [])] });
  }
  for (const p of db.prepare("SELECT DISTINCT p.name FROM programs p WHERE EXISTS (SELECT 1 FROM student_summary s WHERE s.program_id = p.id)").all()) {
    entries.push({ say: words(p.name).join(" "), title: `Program ${p.name}`, kind: "program", like: [p.name] });
  }
  for (const s of db.prepare("SELECT specialization AS name, COUNT(*) AS n FROM student_summary WHERE specialization IS NOT NULL GROUP BY 1 HAVING n >= 3").all()) {
    entries.push({ say: words(s.name).join(" "), title: `Specialization ${s.name}`, kind: "specialization", like: [s.name] });
  }
  db.close();
  const flat = entries.flatMap((entry) => entry.like);
  const vectors = await embed(flat);
  let at = 0;
  for (const entry of entries) {
    entry.vectors = vectors.slice(at, at + entry.like.length);
    at += entry.like.length;
  }
  index = { version, entries };
  log.info("meaning index built", { model: EMBED_MODEL, entries: entries.length, phrases: flat.length, ms: Date.now() - started });
  return index;
}

// The things in the data, or ideas the reader knows, that mean something like `phrase`.
// Returns [{ say, title, kind, score }], best first; empty when nothing is alike enough.
export async function meaningsOf(phrase, { limit = 3, threshold = ALIKE } = {}) {
  try {
    const { entries } = await loadIndex();
    const [vector] = await embed([phrase]);
    return entries
      .map((entry) => ({ say: entry.say, title: entry.title, kind: entry.kind, score: Math.max(...entry.vectors.map((v) => alike(vector, v))) }))
      .filter((m) => m.score >= threshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  } catch (err) {
    log.warn("meaning match not available", { reason: clean(err.message, 200) });
    return [];
  }
}

// ---------------------------------------------------------------- is this a question for the database?

// Messages of each kind, in varied wording. A new message is compared with all of them by
// meaning, and the five most alike decide. In a first trial (examples taken from the reader's
// test questions, 40 new messages) this was right 36 times against 32 for the reader's word
// rules, whose mistakes were mostly chat taken for a search. That is what it is used to catch.
const FOR_THE_DATABASE = [
  "how many students graduated in 2024 from the school of business", "show me alumni working at infosys", "list all girls in btech who joined in 2023",
  "who has the highest cgpa in computer science", "count of students in each school", "average cgpa by program for the 2026 batch", "ey employees from the 2025 batch",
  "mba students specialising in finance with cgpa above 8", "alumni who graduated between 2023 and 2025 without linkedin", "which companies hired the most people",
  "current design students", "pg law students", "how many total students are there", "top 5 students by cgpa", "top 5 companies", "gender wise count of mba students",
  "students with cgpa above 9 in btech", "aiml students who joined after 2022", "data science alumni who are placed", "unplaced graduates of 2025", "average cgpa of law alumni",
  "what is the highest cgpa in mba", "students without a phone number", "llm passouts", "how many women graduated from liberal arts", "alumni of the design school with verified linkedin",
  "year wise passouts", "school wise average cgpa", "people working at thomson reuters", "students who joined in 2021 and graduated in 2025", "find a student by name",
  "email of a student by usn", "which company did he join", "where does she work", "is he placed anywhere", "details of this student", "phone number of that alumnus",
  "boys versus girls in each program", "which school has the most alumni", "students who do not have linkedin", "toppers of the 2025 batch in law", "is there anyone named so in btech",
  "show 50 students of the design school", "how many of them are women", "and for law", "show their emails", "sort them by cgpa", "break that down by program", "only those who joined in 2022",
  "look up the students in this file", "how many of these are alumni", "who among them has a job", "list everyone in data science", "number of graduates per year", "anyone at deloitte",
];
const JUST_CHAT = [
  "hi", "hello there", "thanks a lot", "sure", "ok great", "good morning", "bye", "how are you", "who are you", "what can you do", "is this app safe", "tell me a joke",
  "write a short reunion invite", "draft an email to the dean", "write a thank you message for donors", "rephrase this sentence politely", "make it shorter", "make that sound friendlier",
  "fix the grammar in this", "translate this to kannada", "summarise the notes above", "what should i write in a welcome note", "give me ideas for a reunion theme",
  "what does cgpa mean", "explain what an alumni network is", "what is the difference between ug and pg", "what is machine learning", "explain sql joins", "how do i write a query",
  "can you help me plan an alumni meet", "how are reunions usually organised", "what is a good venue for 200 guests", "should we send invites by email or whatsapp",
  "i am tired today", "that helps", "lol", "nice", "do you remember what i said earlier", "what time is it", "suggest a subject line for the newsletter", "write a poem about college days",
  "give me three icebreaker questions", "help me word an apology", "what does passout mean", "is cgpa out of ten everywhere",
];
let examples = null;
async function loadExamples() {
  if (!examples) {
    const vectors = await embed([...FOR_THE_DATABASE, ...JUST_CHAT]);
    examples = vectors.map((vector, i) => ({ vector, search: i < FOR_THE_DATABASE.length }));
  }
  return examples;
}

// How many of the five most alike examples are database questions (0 to 5), or null when the
// model cannot be reached. 0 or 1: clearly chat. 4 or 5: clearly a question for the database.
export async function searchLikeness(text) {
  try {
    const known = await loadExamples();
    const [vector] = await embed([text]);
    return known
      .map((example) => ({ score: alike(vector, example.vector), search: example.search }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .filter((example) => example.search).length;
  } catch (err) {
    log.warn("could not judge whether a message is a search", { reason: clean(err.message, 200) });
    return null;
  }
}

// Called once when the backend starts, so the first question does not wait for the index.
export function preloadMeanings() {
  Promise.all([loadIndex(), loadExamples()]).catch((err) => log.warn("meaning index could not be built yet", { reason: clean(err.message, 200) }));
}
