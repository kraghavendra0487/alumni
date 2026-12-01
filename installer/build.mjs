// Builds AlumniSetup.exe: an installer that contains the app, the database,
// its own copy of Node, and the AI model with a CPU-only copy of Ollama.
//
//   npm run package                      (from the project folder)
//   node installer/build.mjs --stage-only     prepare and test the files, skip the installer
//   node installer/build.mjs --installer-only  build the installer from the files already prepared
//   node installer/build.mjs --skip-test      do not run the self-test
//   node installer/build.mjs --version=1.2.0
//
// Needs on this computer: Node, Ollama with the chat model already downloaded,
// and the database (backend/data/alumni.db). The installer itself is Setup.cs,
// compiled with the C# compiler that is part of Windows: no extra tools.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, cpSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const STAGE = path.join(HERE, "stage");
const OUTPUT = path.join(HERE, "output");

const flag = (name) => process.argv.includes(`--${name}`);
const option = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const version = option("version", "1.0.0");

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const step = (text) => console.log(`\n== ${text}`);
const fail = (text) => {
  console.error(`\nBUILD FAILED: ${text}`);
  process.exit(1);
};
function folderSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? folderSize(full) : statSync(full).size;
  }
  return total;
}
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) fail(`${command}: ${result.error.message}`);
  return result.status;
}

if (flag("installer-only")) {
  if (!existsSync(path.join(STAGE, "app", "config.json"))) fail("there are no staged files yet. Run without --installer-only first.");
} else {
// ---------------------------------------------------------------- 1. clean start
step("Preparing a clean staging folder");
rmSync(STAGE, { recursive: true, force: true });
for (const dir of ["app/backend/data", "app/frontend", "runtime", "ollama/lib/ollama", "models", "licenses"]) {
  mkdirSync(path.join(STAGE, dir), { recursive: true });
}

// ---------------------------------------------------------------- 2. the page
step("Building the page");
if (run("npm", ["run", "build"], { cwd: path.join(ROOT, "frontend"), shell: true }) !== 0) fail("the page did not build");
cpSync(path.join(ROOT, "frontend", "dist"), path.join(STAGE, "app", "frontend", "dist"), { recursive: true });

// ---------------------------------------------------------------- 3. the server
step("Copying the server");
const backend = path.join(ROOT, "backend");
for (const name of readdirSync(backend)) {
  if (["data", "logs", "scripts", "package-lock.json"].includes(name)) continue; // data is copied separately below
  cpSync(path.join(backend, name), path.join(STAGE, "app", "backend", name), { recursive: true });
}
if (!existsSync(path.join(STAGE, "app", "backend", "node_modules", "express"))) {
  fail("backend/node_modules is missing. Run: npm run install:all");
}

// ---------------------------------------------------------------- 4. the database
step("Copying the database");
const sourceDb = path.join(backend, "data", "alumni.db");
if (!existsSync(sourceDb)) fail("backend/data/alumni.db not found. Run: npm run import");
const stagedDb = path.join(STAGE, "app", "backend", "data", "alumni.db");
{
  // VACUUM INTO writes one clean, complete file even while the app is running.
  const db = new DatabaseSync(sourceDb);
  db.exec(`VACUUM INTO '${stagedDb.replaceAll("'", "''")}'`);
  db.close();
  const copy = new DatabaseSync(stagedDb);
  const students = copy.prepare("SELECT COUNT(*) AS n FROM students").get().n;
  const summary = copy.prepare("SELECT COUNT(*) AS n FROM student_summary").get().n;
  const health = copy.prepare("PRAGMA integrity_check").get().integrity_check;
  copy.close();
  if (health !== "ok" || !students || students !== summary) fail(`database copy looks wrong (${health}, ${students} students, ${summary} in the list)`);
  console.log(`${students} students, ${mb(statSync(stagedDb).size)}`);
}

// ---------------------------------------------------------------- 5. Node
step("Copying Node");
copyFileSync(process.execPath, path.join(STAGE, "runtime", "node.exe"));
const nodeLicense = path.join(path.dirname(process.execPath), "LICENSE");
if (existsSync(nodeLicense)) copyFileSync(nodeLicense, path.join(STAGE, "licenses", "Node-LICENSE.txt"));
console.log(`${process.version}, ${mb(statSync(process.execPath).size)}`);

// ---------------------------------------------------------------- 6. the model
const chatSource = ["chat.js", "server.js"].map((name) => readFileSync(path.join(backend, name), "utf8")).join("\n");
const model = option("model", chatSource.match(/CHAT_MODEL\s*=\s*process\.env\.CHAT_MODEL\s*\|\|\s*"([^"]+)"/)?.[1]);
if (!model) fail("could not tell which chat model the server uses; pass --model=name:tag");

step(`Copying the AI model (${model}) and a CPU-only copy of Ollama`);
const ollamaDir = [path.join(process.env.LOCALAPPDATA || "", "Programs", "Ollama"), "C:\\Program Files\\Ollama"].find((d) =>
  existsSync(path.join(d, "ollama.exe"))
);
if (!ollamaDir) fail("Ollama is not installed on this computer");
copyFileSync(path.join(ollamaDir, "ollama.exe"), path.join(STAGE, "ollama", "ollama.exe"));
// Only the files directly in lib/ollama: the sub-folders are graphics-card libraries (several GB).
for (const entry of readdirSync(path.join(ollamaDir, "lib", "ollama"), { withFileTypes: true })) {
  if (entry.isFile()) copyFileSync(path.join(ollamaDir, "lib", "ollama", entry.name), path.join(STAGE, "ollama", "lib", "ollama", entry.name));
}

const modelsDir = process.env.OLLAMA_MODELS || path.join(os.homedir(), ".ollama", "models");
const [modelPath, tag = "latest"] = model.split(":");
const repo = modelPath.includes("/") ? modelPath : `library/${modelPath}`;
const digests = new Set();
let manifests = 0;
for (const [folder, host] of [["manifests", "registry.ollama.ai"], ["manifests-v2", "ollama.com"]]) {
  const relative = path.join(folder, host, ...repo.split("/"), tag);
  const file = path.join(modelsDir, relative);
  if (!existsSync(file)) continue;
  manifests++;
  mkdirSync(path.dirname(path.join(STAGE, "models", relative)), { recursive: true });
  copyFileSync(file, path.join(STAGE, "models", relative));
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  for (const layer of [manifest.config, ...(manifest.layers || [])]) {
    if (!layer?.digest) continue;
    digests.add(layer.digest);
    if (String(layer.mediaType).includes("license")) {
      copyFileSync(path.join(modelsDir, "blobs", layer.digest.replace(":", "-")), path.join(STAGE, "licenses", "Chat-model-LICENSE.txt"));
    }
  }
}
if (!manifests) fail(`the model ${model} is not downloaded. Run: ollama pull ${model}`);
mkdirSync(path.join(STAGE, "models", "blobs"), { recursive: true });
for (const digest of digests) {
  const name = digest.replace(":", "-");
  const blob = path.join(modelsDir, "blobs", name);
  if (!existsSync(blob)) fail(`model file ${name} is missing. Run: ollama pull ${model}`);
  copyFileSync(blob, path.join(STAGE, "models", "blobs", name));
  const info = path.join(modelsDir, "metadata", `${name}.json`);
  if (existsSync(info)) {
    mkdirSync(path.join(STAGE, "models", "metadata"), { recursive: true });
    copyFileSync(info, path.join(STAGE, "models", "metadata", `${name}.json`));
  }
}
console.log(`model ${mb(folderSize(path.join(STAGE, "models")))}, Ollama ${mb(folderSize(path.join(STAGE, "ollama")))}`);

// ---------------------------------------------------------------- 7. launcher
step("Adding the launcher");
copyFileSync(path.join(HERE, "launcher.js"), path.join(STAGE, "app", "launcher.js"));
copyFileSync(path.join(HERE, "alumni.ico"), path.join(STAGE, "alumni.ico"));
copyFileSync(path.join(HERE, "notice.txt"), path.join(STAGE, "READ ME FIRST.txt"));
writeFileSync(path.join(STAGE, "app", "package.json"), JSON.stringify({ name: "alumni-app", private: true, type: "module" }, null, 2));
writeFileSync(path.join(STAGE, "app", "config.json"), JSON.stringify({ version, model, built: new Date().toISOString() }, null, 2));
console.log(`staged files: ${mb(folderSize(STAGE))}`);

// ---------------------------------------------------------------- 8. self-test
function selfTest(nodeExe, launcher, label) {
  step(`Self-test of ${label} (starts the app, checks data, page and chat, then stops)`);
  const status = run(nodeExe, [launcher, "--self-test"], { timeout: 15 * 60 * 1000, env: { ...process.env, NO_COLOR: "1", LOG_LEVEL: "warn" } });
  return status === 0;
}
function removeRunFiles(appRoot) {
  rmSync(path.join(appRoot, "app", "backend", "logs"), { recursive: true, force: true });
  rmSync(path.join(appRoot, "app", "running.json"), { force: true });
  // chats.db is the chat history: each person who installs starts with an empty one
  for (const extra of ["alumni.db-wal", "alumni.db-shm", "chats.db", "chats.db-wal", "chats.db-shm"]) rmSync(path.join(appRoot, "app", "backend", "data", extra), { force: true });
}
if (!flag("skip-test")) {
  const ok = selfTest(path.join(STAGE, "runtime", "node.exe"), path.join(STAGE, "app", "launcher.js"), "the staged files");
  removeRunFiles(STAGE); // do not ship test logs
  if (!ok) fail("the staged app did not pass its self-test");
}
if (flag("stage-only")) {
  console.log(`\nStaged app is ready in ${STAGE}`);
  process.exit(0);
}
}

// ---------------------------------------------------------------- 9. installer
// The installer is our own small program (Setup.cs) with the staged files attached to it.
// It is compiled with the C# compiler that is part of Windows, so nothing has to be installed.
step("Compiling the installer program");
const csc = ["Framework64", "Framework"]
  .map((folder) => path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", folder, "v4.0.30319", "csc.exe"))
  .find((file) => existsSync(file));
if (!csc) fail("the C# compiler that comes with Windows (.NET Framework 4) was not found");
mkdirSync(OUTPUT, { recursive: true });
const stub = path.join(OUTPUT, "setup-stub.exe");
const versionFile = path.join(OUTPUT, "version.cs");
const stagedVersion = JSON.parse(readFileSync(path.join(STAGE, "app", "config.json"), "utf8")).version;
const fileVersion = /^\d+(\.\d+){1,3}$/.test(stagedVersion) ? stagedVersion : "1.0.0";
writeFileSync(versionFile, `[assembly: System.Reflection.AssemblyVersion("${fileVersion}")]\n[assembly: System.Reflection.AssemblyFileVersion("${fileVersion}")]\n`);
const compiled = run(csc, [
  "/nologo", "/target:winexe", "/optimize+", "/platform:anycpu",
  `/win32icon:${path.join(HERE, "alumni.ico")}`,
  `/resource:${path.join(HERE, "notice.txt")},notice.txt`,
  "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", "/r:System.IO.Compression.dll", "/r:Microsoft.CSharp.dll",
  `/out:${stub}`,
  path.join(HERE, "Setup.cs"), versionFile,
]);
rmSync(versionFile, { force: true });
if (compiled !== 0) fail("the installer program did not compile");

step("Building AlumniSetup.exe (about a minute)");
const installer = path.join(OUTPUT, "AlumniSetup.exe");
{
  const packed = spawnSync(stub, ["/pack", STAGE, installer], { encoding: "utf8" });
  process.stdout.write(`${packed.stdout || ""}${packed.stderr || ""}`);
  rmSync(stub, { force: true });
  if (packed.error || packed.status !== 0) fail(`the files could not be attached${packed.error ? ` (${packed.error.message})` : ""}`);
}

const hash = createHash("sha256");
await new Promise((resolve, reject) => createReadStream(installer).on("data", (chunk) => hash.update(chunk)).on("end", resolve).on("error", reject));
console.log(`\nDone.\n  ${installer}\n  size    ${mb(statSync(installer).size)}\n  sha256  ${hash.digest("hex")}`);
