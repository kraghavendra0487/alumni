// Small fetch layer with an in-memory cache, so going back to a page, filter
// or student you have already seen is instant. Nothing is written to disk.

import { createLogger, safeUrl } from "./logger.js";

const log = createLogger("api");
const SLOW_MS = 1000;

const cache = new Map(); // url -> data
const inflight = new Map(); // url -> promise
const MAX_ENTRIES = 300;

async function request(url, signal) {
  const started = performance.now();
  const took = () => Math.round(performance.now() - started);
  const shown = safeUrl(url);
  let res;
  try {
    res = await fetch(url, { signal });
  } catch (err) {
    if (err.name === "AbortError") log.debug(`cancelled ${shown}`, { ms: took() });
    else log.error(`no answer from the server: ${shown}`, { ms: took(), reason: err.message });
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    log.warn(`request failed: ${shown}`, { status: res.status, ms: took(), reason: data.error });
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  const ms = took();
  if (ms > SLOW_MS) log.warn(`slow request: ${shown}`, { status: res.status, ms });
  else log.debug(`GET ${shown}`, { status: res.status, ms });
  return data;
}

export function getCached(url) {
  return cache.get(url);
}

export function fetchCached(url, { signal } = {}) {
  if (cache.has(url)) {
    log.debug(`from memory ${safeUrl(url)}`);
    return Promise.resolve(cache.get(url));
  }
  if (inflight.has(url)) return inflight.get(url);
  const promise = request(url, signal)
    .then((data) => {
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(url, data);
      return data;
    })
    .finally(() => {
      if (inflight.get(url) === promise) inflight.delete(url);
    });
  inflight.set(url, promise);
  // A cancelled request must not be handed to the next caller asking for the same URL.
  signal?.addEventListener("abort", () => {
    if (inflight.get(url) === promise) inflight.delete(url);
  });
  return promise;
}

// Load something in the background because the user will probably ask for it next.
export function prefetch(url) {
  if (!cache.has(url) && !inflight.has(url)) fetchCached(url).catch(() => {});
}

export function clearCache() {
  cache.clear();
}

// Always asks the server (used for the health check).
export function fetchFresh(url) {
  return request(url);
}
