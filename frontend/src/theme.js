// Light or dark colours. "system" follows the computer's own setting; a choice of
// light or dark is kept in this browser. index.html applies the saved choice before
// the page is drawn, so there is no flash of the wrong colours.

const KEY = "alumni.theme";
const ORDER = ["system", "light", "dark"];

export const THEME_LABEL = { system: "Theme: System", light: "Theme: Light", dark: "Theme: Dark" };
export const THEME_ICON = { system: "monitor", light: "sun", dark: "moon" };

export const nextTheme = (theme) => ORDER[(ORDER.indexOf(theme) + 1) % ORDER.length];

export function loadTheme() {
  try {
    const stored = localStorage.getItem(KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

export function applyTheme(theme) {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  try {
    if (theme === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, theme);
  } catch {
    // storage is blocked: the choice lasts until the page is reloaded
  }
}
