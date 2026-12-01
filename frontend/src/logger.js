// Logging for the page.
//
// - Every line is printed in the browser console (F12).
// - Lines at "info" and above are also sent to the backend in small batches, so
//   they appear in the server terminal and log file with a [web] tag.
//
// Console detail: "debug" while developing, "info" in the built version.
// Change it with  ?log=debug  in the address bar, or  localStorage.logLevel = "debug".
//
// Never log student data (names, emails, phones, search text, chat text).

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SEND_FROM = LEVELS.info;
const MAX_QUEUE = 100;

function chosenLevel() {
  let stored = null;
  try {
    const fromUrl = new URLSearchParams(window.location.search).get("log");
    if (fromUrl && LEVELS[fromUrl]) window.localStorage.setItem("logLevel", fromUrl);
    stored = window.localStorage.getItem("logLevel");
  } catch {
    // storage can be blocked; fall back to the default
  }
  return LEVELS[stored] ? stored : import.meta.env?.DEV ? "debug" : "info";
}

const inBrowser = typeof window !== "undefined" && typeof document !== "undefined";
const consoleLevel = inBrowser ? chosenLevel() : "error";
const session = Math.random().toString(36).slice(2, 8); // tells one browser tab from another
const started = inBrowser ? performance.now() : 0;
let queue = [];
let timer = null;

// Search text can be a person's name, email or phone number: show only its length.
export function safeUrl(url) {
  const [path, query = ""] = String(url).split("?");
  if (!query) return path;
  const params = new URLSearchParams(query);
  for (const key of ["q", "search", "email", "phone"]) {
    if (params.has(key)) params.set(key, `(${params.get(key).length}-chars)`);
  }
  return `${path}?${decodeURIComponent(params.toString())}`;
}

function send(useBeacon = false) {
  clearTimeout(timer);
  timer = null;
  if (!queue.length) return;
  const body = JSON.stringify({ session, entries: queue });
  queue = [];
  try {
    if (useBeacon && navigator.sendBeacon) {
      navigator.sendBeacon("/api/logs", new Blob([body], { type: "application/json" }));
    } else {
      // A failed upload is dropped on purpose: logging it would only loop.
      fetch("/api/logs", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {});
    }
  } catch {
    // nothing more to do
  }
}

function write(level, scope, message, fields, error) {
  if (!inBrowser) return;
  if (LEVELS[level] >= LEVELS[consoleLevel]) {
    const seconds = ((performance.now() - started) / 1000).toFixed(2).padStart(7);
    const args = [`%c${seconds}s %c${level.toUpperCase().padEnd(5)}%c [${scope}] ${message}`, "color:gray", STYLE[level], ""];
    if (fields && Object.keys(fields).length) args.push(fields);
    if (error) args.push(error);
    console[level === "debug" ? "log" : level](...args);
  }
  if (LEVELS[level] >= SEND_FROM) {
    if (queue.length >= MAX_QUEUE) queue.shift();
    queue.push({ level, scope, message, fields, stack: error?.stack });
    if (level === "error" || queue.length >= 20) send();
    else if (!timer) timer = setTimeout(send, 2000);
  }
}

const STYLE = {
  debug: "color:gray",
  info: "color:#2563eb;font-weight:600",
  warn: "color:#b45309;font-weight:600",
  error: "color:#b91c1c;font-weight:600",
};

// A logger for one part of the page:  const log = createLogger("api");  log.info("message", { key: value })
export function createLogger(scope) {
  return {
    debug: (message, fields) => write("debug", scope, message, fields),
    info: (message, fields) => write("info", scope, message, fields),
    warn: (message, fields, error) => write("warn", scope, message, fields, error),
    error: (message, fields, error) => write("error", scope, message, fields, error),
  };
}

// Call once when the page starts: reports load time and catches errors nothing else handled.
export function startLogging() {
  if (!inBrowser) return;
  const log = createLogger("app");

  window.addEventListener("error", (event) => {
    if (!event.error && !event.message) return; // e.g. an image that failed to load
    log.error(`uncaught error: ${event.message || event.error?.message}`, { at: `${safeUrl(event.filename || "")}:${event.lineno || 0}` }, event.error);
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    if (reason?.name === "AbortError") return; // a request we cancelled ourselves
    log.error(`unhandled promise rejection: ${reason?.message || String(reason)}`, {}, reason instanceof Error ? reason : undefined);
  });
  // Send what is left when the tab is hidden or closed.
  window.addEventListener("pagehide", () => send(true));
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && send(true));

  window.addEventListener("load", () => {
    setTimeout(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      log.info("page loaded", {
        mode: import.meta.env?.DEV ? "dev" : "built",
        page: safeUrl(window.location.pathname + window.location.search),
        ready_ms: nav ? Math.round(nav.domContentLoadedEventEnd) : undefined,
        load_ms: nav ? Math.round(nav.loadEventEnd) : undefined,
        screen: `${window.innerWidth}x${window.innerHeight}`,
        console_level: consoleLevel,
      });
    }, 0);
  });
}
