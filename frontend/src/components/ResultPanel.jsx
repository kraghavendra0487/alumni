import { useEffect, useMemo, useRef, useState } from "react";
import Icon from "./Icon.jsx";
import { createLogger } from "../logger.js";

const log = createLogger("panel");

// The panel that opens beside the chat for one database answer: the whole table, with the
// wording and the query both open for editing. Nothing done here is added to the chat or saved.

const PREFS_KEY = "alumni.resultPanel"; // width, rows and row spacing, remembered in this browser
const readPrefs = () => {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY)) || {};
  } catch {
    return {};
  }
};
const savePrefs = (change) => {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...readPrefs(), ...change }));
  } catch {
    // storage is blocked: the settings last until the page is reloaded
  }
};

async function post(url, body) {
  let res;
  try {
    res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("The app's backend is not reachable.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const STATUS = ["graduated", "current", "unknown"];
const blank = (value) => value === null || value === undefined || value === "–" || value === "";
const number = (value) => (typeof value === "number" ? value : /^-?[\d,]+(\.\d+)?$/.test(String(value)) ? Number(String(value).replace(/,/g, "")) : null);

function Cell({ value }) {
  if (blank(value)) return <span className="muted">–</span>;
  const text = String(value);
  if (STATUS.includes(text.toLowerCase())) return <span className={`badge ${text.toLowerCase()}`}>{text}</span>;
  if (/^https?:\/\/\S+$/.test(text)) {
    return (
      <a href={text} target="_blank" rel="noreferrer">
        {text.replace(/^https?:\/\/(www\.)?/, "")}
      </a>
    );
  }
  return text;
}

// A small pop-over that stays open while its boxes are ticked.
function Popover({ label, icon, children }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e) => !box.current?.contains(e.target) && setOpen(false);
    const onKey = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <span className="menu" ref={box}>
      <button type="button" className="secondary rp-tool" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={icon} size={15} />
        {label}
      </button>
      {open && <div className="menu-list rp-pop">{children}</div>}
    </span>
  );
}

export default function ResultPanel({ item, onClose }) {
  const prefs = useRef(readPrefs()).current;
  const [reading, setReading] = useState(item.lookup.reading);
  const [page, setPage] = useState(null); // the full result of the search
  const [rows, setRows] = useState(item.lookup.reading?.limit || prefs.rows || 100);
  const [question, setQuestion] = useState(item.question);
  const [view, setView] = useState("table");
  const [full, setFull] = useState(false);
  const [closing, setClosing] = useState(false);
  const [busy, setBusy] = useState(true);
  const [problem, setProblem] = useState("");
  const [choice, setChoice] = useState({}); // columns the person switched on or off: title -> true/false
  const [sort, setSort] = useState(null); // { index, desc }
  const [find, setFind] = useState("");
  const [compact, setCompact] = useState(Boolean(prefs.compact));
  const [sql, setSql] = useState("");
  const [own, setOwn] = useState(null); // the result of a query edited by hand
  const [sqlBusy, setSqlBusy] = useState(false);
  const [sqlProblem, setSqlProblem] = useState("");
  const [tables, setTables] = useState(null);
  const [width, setWidth] = useState(prefs.width || null);
  const panel = useRef(null);

  // Fetch the whole table for the search (again whenever the search or the number of rows changes).
  useEffect(() => {
    let live = true;
    setBusy(true);
    setProblem("");
    post("/api/ask/run", { reading, rows }).then(
      (d) => {
        if (!live) return;
        setPage(d.page);
        setSql(d.page.sql);
        setBusy(false);
      },
      (e) => {
        if (!live) return;
        setProblem(e.message);
        setBusy(false);
      }
    );
    return () => {
      live = false;
    };
  }, [reading, rows]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && full && setFull(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [full]);

  const close = () => {
    setClosing(true);
    setTimeout(onClose, 170); // let it slide shut first
  };

  // ---- editing the wording
  const rerun = async () => {
    const text = question.trim();
    if (!text || busy) return;
    setBusy(true);
    setProblem("");
    try {
      const d = await post("/api/ask", { question: text, before: item.lookup.before || null, rows });
      if (!d.search) {
        setProblem(d.unclear || "That was not understood as a search. Try wording such as “alumni of the School of Law who graduated in 2025”.");
        setBusy(false);
        return;
      }
      setOwn(null);
      setChoice({});
      setSort(null);
      setFind("");
      setView("table");
      setReading(d.reading); // fetches the table for the new reading
      log.info("search edited in the panel", { chars: text.length });
    } catch (e) {
      setProblem(e.message);
      setBusy(false);
    }
  };

  // ---- editing the query
  const runSql = async () => {
    if (!sql.trim() || sqlBusy) return;
    setSqlBusy(true);
    setSqlProblem("");
    try {
      const d = await post("/api/sql", { sql });
      setOwn({ columns: d.columns.map((title) => ({ title, show: true })), rows: d.rows, more: d.more, ms: d.ms });
      setChoice({});
      setSort(null);
      setFind("");
      setView("table");
      log.info("hand-edited query run", { rows: d.rows.length });
    } catch (e) {
      setSqlProblem(e.message);
    } finally {
      setSqlBusy(false);
    }
  };
  const showTables = () => {
    if (tables) return;
    fetch("/api/sql/tables")
      .then((r) => r.json())
      .then((d) => setTables(d.tables), () => setTables([]));
  };

  // ---- the table as shown: chosen columns, filtered, sorted
  const data = own || page?.table;
  const shown = useMemo(() => {
    if (!data) return { columns: [], rows: [] };
    const keep = data.columns.map((c, i) => ((choice[c.title] ?? c.show) ? i : -1)).filter((i) => i >= 0);
    const needle = find.trim().toLowerCase();
    let list = needle ? data.rows.filter((row) => keep.some((i) => String(row[i] ?? "").toLowerCase().includes(needle))) : data.rows;
    if (sort) {
      const flip = sort.desc ? -1 : 1;
      list = [...list].sort((a, b) => {
        const [x, y] = [a[sort.index], b[sort.index]];
        if (blank(x) || blank(y)) return blank(x) === blank(y) ? 0 : blank(x) ? 1 : -1; // empty cells always last
        const [nx, ny] = [number(x), number(y)];
        return flip * (nx !== null && ny !== null ? nx - ny : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: "base" }));
      });
    }
    return { columns: keep.map((i) => ({ ...data.columns[i], index: i })), rows: list };
  }, [data, choice, find, sort]);

  const downloadCsv = () => {
    const cell = (value) => (blank(value) ? "" : `"${String(value).replace(/"/g, '""')}"`);
    const lines = [shown.columns.map((c) => cell(c.title)).join(","), ...shown.rows.map((row) => shown.columns.map((c) => cell(row[c.index])).join(","))];
    const url = URL.createObjectURL(new Blob(["﻿", lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
    const link = Object.assign(document.createElement("a"), { href: url, download: "alumni-result.csv" });
    link.click();
    URL.revokeObjectURL(url);
    log.info("result downloaded", { rows: shown.rows.length, columns: shown.columns.length });
  };

  // ---- dragging the edge to resize
  const startResize = (e) => {
    e.preventDefault();
    const frame = panel.current.parentElement.getBoundingClientRect();
    const move = (ev) => setWidth(Math.round(Math.min(Math.max(frame.right - ev.clientX, 380), frame.width - 340)));
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      document.body.classList.remove("resizing");
      setWidth((w) => {
        savePrefs({ width: w });
        return w;
      });
    };
    document.body.classList.add("resizing");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  };

  const total = own ? own.rows.length : page?.total ?? 0;
  const loaded = data?.rows.length ?? 0;
  const hiddenPersonal = !own && data?.columns.some((c) => c.personal && !(choice[c.title] ?? c.show));

  return (
    <aside
      ref={panel}
      className={["result-panel", full && "full", closing && "closing", compact && "compact"].filter(Boolean).join(" ")}
      style={!full && width ? { flexBasis: width } : undefined}
      aria-label="Result"
    >
      {!full && <div className="rp-resize" onPointerDown={startResize} title="Drag to resize" />}

      <header className="rp-head">
        <Icon name="table" size={18} />
        <h2 title={question}>{own ? "Result of your query" : page?.headline || "Result"}</h2>
        <span className="spacer" />
        <button type="button" className="icon-button" onClick={() => setFull(!full)} title={full ? "Back to half the page (Esc)" : "Full screen"} aria-label={full ? "Leave full screen" : "Full screen"}>
          <Icon name={full ? "shrink" : "expand"} size={17} />
        </button>
        <button type="button" className="icon-button" onClick={close} title="Close" aria-label="Close the result">
          <Icon name="close" size={18} />
        </button>
      </header>

      {/* the wording, open for editing */}
      <form
        className="rp-ask"
        onSubmit={(e) => {
          e.preventDefault();
          rerun();
        }}
      >
        <input value={question} onChange={(e) => setQuestion(e.target.value)} aria-label="The search, in words" placeholder="Describe what to find" spellCheck={false} />
        <button type="submit" disabled={busy || !question.trim()} title="Search again with this wording">
          Search
        </button>
      </form>

      {page && !own && (
        <div className="rp-read">
          <div className="chips">
            <span className="muted">Understood as</span>
            {page.understood.map((c) => (
              <span className="chip" key={c}>
                {c}
              </span>
            ))}
          </div>
          {page.notes.length > 0 && (
            <ul className="lookup-notes">
              {page.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {own && (
        <p className="review rp-own">
          Showing what your edited query returned{own.more ? " (the first 500 rows)" : ""}.{" "}
          <button type="button" className="link" onClick={() => setOwn(null)}>
            Back to the search result
          </button>
        </p>
      )}
      {problem && <p className="error rp-problem">{problem}</p>}

      <div className="rp-bar">
        <nav className="tabs">
          <button type="button" className={view === "table" ? "tab on" : "tab"} onClick={() => setView("table")}>
            Table
          </button>
          <button type="button" className={view === "query" ? "tab on" : "tab"} onClick={() => setView("query")}>
            Query
          </button>
          {page?.record && !own && (
            <button type="button" className={view === "record" ? "tab on" : "tab"} onClick={() => setView("record")}>
              Full record
            </button>
          )}
        </nav>
        {view === "table" && (
          <>
            <input className="rp-find" type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="Filter these rows" aria-label="Filter these rows" />
            <span className="spacer" />
            <Popover label="Columns" icon="sliders">
              {(data?.columns || []).map((c) => (
                <label className="rp-tick" key={c.title}>
                  <input type="checkbox" checked={choice[c.title] ?? c.show} onChange={(e) => setChoice({ ...choice, [c.title]: e.target.checked })} />
                  {c.title}
                  {c.personal && <span className="muted">personal</span>}
                </label>
              ))}
              {Object.keys(choice).length > 0 && (
                <button type="button" className="link" onClick={() => setChoice({})}>
                  Back to the suggested columns
                </button>
              )}
            </Popover>
            <Popover label="View" icon="monitor">
              {!own && page?.kind === "list" && (
                <label className="rp-tick">
                  Rows to load
                  <select
                    value={rows}
                    onChange={(e) => {
                      setRows(Number(e.target.value));
                      savePrefs({ rows: Number(e.target.value) });
                    }}
                  >
                    {[...new Set([rows, 25, 50, 100, 250, 500])].sort((a, b) => a - b).map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="rp-tick">
                <input
                  type="checkbox"
                  checked={compact}
                  onChange={(e) => {
                    setCompact(e.target.checked);
                    savePrefs({ compact: e.target.checked });
                  }}
                />
                Compact rows
              </label>
            </Popover>
            <button type="button" className="secondary rp-tool" onClick={downloadCsv} disabled={!shown.rows.length} title="Download what is shown as a spreadsheet file">
              <Icon name="download" size={15} />
              CSV
            </button>
          </>
        )}
      </div>

      {view === "table" && (
        <>
          <div className={busy ? "rp-table loading" : "rp-table"}>
            {!data && busy && <p className="muted rp-empty">Loading the table…</p>}
            {data && shown.rows.length === 0 && <p className="muted rp-empty">{loaded ? "No row contains that text." : "Nothing matched."}</p>}
            {data && shown.rows.length > 0 && (
              <table>
                <thead>
                  <tr>
                    {shown.columns.map((c) => (
                      <th key={c.title}>
                        <button
                          type="button"
                          className="sort"
                          onClick={() => setSort(sort?.index === c.index ? (sort.desc ? null : { index: c.index, desc: true }) : { index: c.index, desc: false })}
                          title="Sort by this column"
                        >
                          {c.title}
                          <span className="arrow">{sort?.index === c.index ? (sort.desc ? "▼" : "▲") : ""}</span>
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shown.rows.map((row, r) => (
                    <tr key={r}>
                      {shown.columns.map((c) => (
                        <td key={c.title}>
                          <Cell value={row[c.index]} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <footer className="rp-foot muted">
            {find.trim() ? `${shown.rows.length.toLocaleString()} of the ${loaded.toLocaleString()} loaded rows contain “${find.trim()}”` : `Showing ${loaded.toLocaleString()} of ${total.toLocaleString()}`}
            {!own && page?.kind === "list" && loaded < total && " · load more rows under View"}
            {hiddenPersonal && " · contact details are hidden: switch them on under Columns"}
            {page && !own && ` · ${page.ms} ms`}
          </footer>
        </>
      )}

      {view === "query" && (
        <div className="rp-query">
          <p className="muted">
            This is the query that was run. Edit it and run it to see something the wording cannot say. It only reads: anything that would change the
            database is refused, and at most 500 rows come back.
          </p>
          <textarea value={sql} onChange={(e) => setSql(e.target.value)} spellCheck={false} aria-label="Query" />
          <div className="rp-query-actions">
            <button type="button" onClick={runSql} disabled={sqlBusy || !sql.trim()}>
              <Icon name="play" size={14} />
              {sqlBusy ? "Running…" : "Run query"}
            </button>
            <button type="button" className="secondary" onClick={() => setSql(page?.sql || "")} disabled={!page || sql === page.sql}>
              Reset
            </button>
            <button type="button" className="secondary" onClick={() => navigator.clipboard?.writeText(sql)}>
              Copy
            </button>
          </div>
          {sqlProblem && <p className="error">{sqlProblem}</p>}
          <details className="rp-tables" onToggle={(e) => e.currentTarget.open && showTables()}>
            <summary>Tables and columns</summary>
            {!tables && <p className="muted">Loading…</p>}
            {tables?.map((t) => (
              <p key={t.name}>
                <code>{t.name}</code> <span className="muted">{t.columns.join(", ")}</span>
              </p>
            ))}
          </details>
        </div>
      )}

      {view === "record" && page?.record && (
        <div className="rp-record">
          <h3>
            {page.record.name} · {page.record.usn}
          </h3>
          {page.record.fields.map((field, i) => (
            <div className="row" key={i}>
              <span className="row-label">{field.label}</span>
              <span>
                <Cell value={field.value.replace(/ \((verified|unverified|review|not_found)\)$/, "")} />
              </span>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}
