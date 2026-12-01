// Starts the installed Alumni app on this computer:
//   1. the AI model (a private copy of Ollama, CPU only, on its own port)
//   2. the Alumni server
//   3. the page in the default browser
// Everything runs on this computer only. Closing this window stops it all.
//
//   node launcher.js              normal start
//   node launcher.js --self-test  start, check that data, page and chat work, then stop

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP_DIR = path.dirname(fileURLToPath(import.meta.url)); // ...\Alumni\app
const ROOT = path.dirname(APP_DIR);
const OLLAMA_EXE = path.join(ROOT, "ollama", "ollama.exe");
const MODELS_DIR = path.join(ROOT, "models");
const LOG_DIR = path.join(APP_DIR, "backend", "logs");
const STATE_FILE = path.join(APP_DIR, "running.json");
const selfTest = process.argv.includes("--self-test");

const config = JSON.parse(readFileSync(path.join(APP_DIR, "config.json"), "utf8"));
const say = (text = "") => console.log(text);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function portIsFree(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}
async function freePort(first) {
  for (let port = first; port < first + 100; port++) if (await portIsFree(port)) return port;
  throw new Error(`No free port found from ${first}`);
}

async function getJson(url, ms = 1500) {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
async function waitFor(url, seconds, what) {
  const until = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < until) {
    try {
      return await getJson(url);
    } catch (err) {
      last = err;
      await sleep(300);
    }
  }
  throw new Error(`${what} did not start within ${seconds} seconds (${last?.message || "no answer"})`);
}

function openBrowser(url) {
  spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
}

let ollama = null;
function cleanUp() {
  try {
    ollama?.kill();
  } catch {
    // already gone
  }
  try {
    rmSync(STATE_FILE, { force: true });
  } catch {
    // not important
  }
}
process.on("exit", cleanUp);
process.on("SIGHUP", () => process.exit(0)); // the window was closed

async function startModel() {
  if (!existsSync(OLLAMA_EXE)) {
    say("  The AI model is not part of this install: chat will be unavailable.");
    return null;
  }
  const port = await freePort(11500);
  mkdirSync(LOG_DIR, { recursive: true });
  const logFile = openSync(path.join(LOG_DIR, "model.log"), "a");
  ollama = spawn(OLLAMA_EXE, ["serve"], {
    env: {
      ...process.env,
      OLLAMA_HOST: `127.0.0.1:${port}`, // own port: does not disturb an Ollama the person already has
      OLLAMA_MODELS: MODELS_DIR,
      OLLAMA_NOPRUNE: "1",
    },
    stdio: ["ignore", logFile, logFile],
    windowsHide: true,
  });
  ollama.on("exit", (code) => {
    if (code !== null && code !== 0) say(`  The AI model stopped unexpectedly (code ${code}). See ${path.join(LOG_DIR, "model.log")}`);
  });
  const url = `http://127.0.0.1:${port}`;
  await waitFor(`${url}/api/version`, 40, "The AI model");
  return url;
}

// Sends one question through the app and waits for the full answer.
// It is sent as a temporary chat, so nothing is saved in the chat history.
async function ask(base, question) {
  const started = Date.now();
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ temporary: true, messages: [{ role: "user", content: question }] }),
    signal: AbortSignal.timeout(300000),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
  const text = await res.text();
  // the reply arrives as lines of JSON, each possibly prefixed with "data: "
  const parts = text
    .split("\n")
    .map((line) => line.replace(/^data:\s*/, "").trim())
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
  const error = parts.find((p) => p.error);
  if (error) throw new Error(error.error);
  if (!parts.some((p) => p.done)) throw new Error("the reply never finished");
  const reply = parts.map((p) => p.delta || "").join("").trim();
  if (!reply) throw new Error("the reply was empty");
  return { parts, seconds: ((Date.now() - started) / 1000).toFixed(1) };
}
// The model answers an ordinary question.
async function chatWorks(base) {
  const { seconds } = await ask(base, "Reply with the single word: hello");
  return `answered in ${seconds} s`;
}
// A question about students is answered from the database, with a table of results.
async function searchWorks(base) {
  const { parts, seconds } = await ask(base, "alumni of the School of Law who graduated in 2025");
  if (!parts.some((p) => p.lookup)) throw new Error("the question was not understood as a search");
  if (!parts.some((p) => p.done && p.fromDatabase)) throw new Error("the answer did not come from the database");
  return `answered from the database in ${seconds} s`;
}

async function runSelfTest(base) {
  let failed = 0;
  const check = async (name, fn) => {
    try {
      say(`  ok    ${name}: ${await fn()}`);
    } catch (err) {
      failed++;
      say(`  FAIL  ${name}: ${err.message}`);
    }
  };
  say("\nSelf-test");
  await check("database", async () => {
    const stats = await getJson(`${base}/api/stats`, 5000);
    if (!stats.students) throw new Error("no students in the database");
    return `${stats.students} students`;
  });
  await check("student list", async () => {
    const list = await getJson(`${base}/api/students?limit=5`, 5000);
    if (list.rows.length !== 5) throw new Error("list did not return rows");
    const detail = await getJson(`${base}/api/students/${list.rows[0].id}`, 5000);
    return `list and details load (${detail.contacts.length} contact values on the first student)`;
  });
  await check("page", async () => {
    const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(5000) });
    const html = await res.text();
    if (!res.ok || !html.includes('id="root"')) throw new Error("the page was not served");
    return "served";
  });
  await check("chat search", () => searchWorks(base));
  await check(`chat (${config.model})`, () => chatWorks(base));
  say(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
  return failed;
}

async function main() {
  process.title = "Alumni - keep this window open";
  say("");
  say(`  Alumni ${config.version}`);
  say("  ----------------------------------------");

  // Already running? Just show the page again.
  if (existsSync(STATE_FILE)) {
    try {
      const { url } = JSON.parse(readFileSync(STATE_FILE, "utf8"));
      await getJson(`${url}/api/health`);
      say(`  Alumni is already running. Opening ${url}`);
      if (!selfTest) openBrowser(url);
      process.removeListener("exit", cleanUp); // the other window owns the running copy
      await sleep(2500);
      return process.exit(0);
    } catch {
      // left over from a copy that is no longer running
    }
  }

  say("  Starting the AI model...");
  let modelUrl = null;
  try {
    modelUrl = await startModel();
  } catch (err) {
    say(`  The AI model could not start (${err.message}). The data still works; chat will not.`);
  }

  say("  Starting the server...");
  const port = await freePort(5180);
  process.env.PORT = String(port);
  process.env.CHAT_MODEL = config.model;
  if (modelUrl) process.env.OLLAMA_URL = modelUrl;
  await import(pathToFileURL(path.join(APP_DIR, "backend", "server.js")).href);

  const url = `http://localhost:${port}`;
  await waitFor(`${url}/api/health`, 30, "The server");
  writeFileSync(STATE_FILE, JSON.stringify({ url, pid: process.pid }));

  if (selfTest) {
    const failed = await runSelfTest(url);
    return process.exit(failed ? 1 : 0);
  }

  openBrowser(url);
  say("");
  say("  ========================================================");
  say(`   Alumni is running:  ${url}`);
  say("   It has been opened in your browser.");
  say("");
  say("   Keep this window open while you use Alumni.");
  say("   Close this window to stop it.");
  say("  ========================================================");
  say("");
}

main().catch(async (err) => {
  say("");
  say(`  Alumni could not start: ${err.message}`);
  say("  This window will close in 30 seconds.");
  if (!selfTest) await sleep(30000);
  process.exit(1);
});
