// The list settings a person chose to keep: filters, sort order and rows per page.
// They are stored in this browser only. Search text is never saved, because it is
// usually someone's name, and neither is the page number.

import { DEFAULT_QUERY, queryFromParams } from "./labels.js";

const KEY = "alumni.savedSettings";
const SAVED_KEYS = Object.keys(DEFAULT_QUERY).filter((k) => k !== "q" && k !== "page");

export const pickSettings = (query) => Object.fromEntries(SAVED_KEYS.map((k) => [k, query[k]]));

export const sameSettings = (a, b) => SAVED_KEYS.every((k) => String(a[k]) === String(b[k]));

export const isDefaultSettings = (query) => sameSettings(query, DEFAULT_QUERY);

// Returns the saved settings, or null if there are none (or the browser blocks storage).
export function loadSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY));
    if (!stored || typeof stored !== "object") return null;
    // run them through the same clean-up as values from the address bar
    const params = new URLSearchParams();
    for (const key of SAVED_KEYS) if (stored[key] !== undefined && stored[key] !== null) params.set(key, stored[key]);
    const settings = pickSettings(queryFromParams(params));
    return isDefaultSettings(settings) ? null : settings;
  } catch {
    return null;
  }
}

// Returns what was saved, or null if the browser would not store it.
export function saveSettings(query) {
  const settings = pickSettings(query);
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
    return settings;
  } catch {
    return null;
  }
}

export function forgetSettings() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // nothing was stored
  }
}
