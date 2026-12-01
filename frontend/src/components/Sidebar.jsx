import { useEffect, useState } from "react";
import Icon from "./Icon.jsx";
import { applyTheme, loadTheme, nextTheme, THEME_ICON, THEME_LABEL } from "../theme.js";

const NAV = [
  { id: "alumni", label: "Alumni data", icon: "users" },
  { id: "chat", label: "Chat with AI", icon: "chat" },
];

// Whether the side bar is folded down to icons. Kept in this browser.
const KEY = "alumni.sidebar";
const wasCollapsed = () => {
  try {
    return localStorage.getItem(KEY) === "collapsed";
  } catch {
    return false;
  }
};
const remember = (collapsed) => {
  try {
    if (collapsed) localStorage.setItem(KEY, "collapsed");
    else localStorage.removeItem(KEY);
  } catch {
    // storage is blocked: the side bar opens wide next time
  }
};

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

// The side bar: switches between the views, folds down to a strip of icons
// (button at the bottom, or Ctrl+B), and holds the light/dark switch.
export default function Sidebar({ view, onView }) {
  const [collapsed, setCollapsed] = useState(wasCollapsed);
  const [theme, setTheme] = useState(loadTheme);

  useEffect(() => remember(collapsed), [collapsed]);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setCollapsed((c) => !c);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const changeTheme = () => {
    const next = nextTheme(theme);
    applyTheme(next);
    setTheme(next);
  };

  const shortcut = isMac ? "⌘B" : "Ctrl+B";

  return (
    <aside className={collapsed ? "sidenav collapsed" : "sidenav"}>
      <div className="brand">
        <span className="brand-mark">
          <Icon name="program" size={19} strokeWidth={2} />
        </span>
        <span className="brand-name nav-label">Alumni</span>
      </div>

      <nav aria-label="Main">
        {NAV.map((item) => (
          <button
            type="button"
            key={item.id}
            className={view === item.id ? "nav-item on" : "nav-item"}
            aria-current={view === item.id ? "page" : undefined}
            data-tip={item.label}
            onClick={() => onView(item.id)}
          >
            <Icon name={item.icon} />
            <span className="nav-label">{item.label}</span>
          </button>
        ))}
      </nav>

      <div className="side-foot">
        <button
          type="button"
          className="nav-item"
          aria-label={`${THEME_LABEL[theme]}. Click to change.`}
          title="Switch between light, dark and the computer's own setting"
          data-tip={THEME_LABEL[theme]}
          onClick={changeTheme}
        >
          <Icon name={THEME_ICON[theme]} />
          <span className="nav-label">{THEME_LABEL[theme]}</span>
        </button>
        <button
          type="button"
          className="nav-item side-collapse"
          aria-expanded={!collapsed}
          data-tip={`Expand side bar · ${shortcut}`}
          onClick={() => setCollapsed(!collapsed)}
        >
          <Icon name={collapsed ? "panelOpen" : "panelClose"} />
          <span className="nav-label">Collapse</span>
          <kbd className="nav-kbd">{shortcut}</kbd>
        </button>
      </div>
    </aside>
  );
}
