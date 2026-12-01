import { useEffect, useRef, useState } from "react";
import Icon from "./Icon.jsx";
import { createLogger } from "../logger.js";
import "../admin.css";

// Everything the chat page shows only in admin mode: the bar under the header, the opening
// screen, the rules and change-log window, and the card with the two confirmations that sits
// under an answer which prepared a change. The rules themselves and all checking live in
// backend/admin.js: this file only shows what the backend says and sends the confirmations.

const log = createLogger("admin");

// Sent on the window after a change was written, so the Alumni data page loads its numbers again.
export const DATA_CHANGED = "alumni:data-changed";

async function request(url, body) {
  let res;
  try {
    res = await fetch(url, body === undefined ? undefined : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("The app's backend is not reachable. Nothing was changed.");
  }
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
}

const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const dayAndClock = (iso) => new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const count = (n, one, many = `${one}s`) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;

export function ShieldIcon({ size = 16 }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3l7.5 2.8v5.4c0 4.6-3 8.4-7.5 9.8-4.5-1.4-7.5-5.2-7.5-9.8V5.8z" />
      <path d="M8.8 12.2l2.3 2.3 4.2-4.6" />
    </svg>
  );
}

// ---------------------------------------------------------------- the card with the two confirmations

const KIND = { update: "Change", insert: "New student", delete: "Deletion", undo: "Undo", restore: "Earlier version" };
const STEP = {
  pending: "Step 1 of 2 · Check",
  reviewed: "Step 2 of 2 · Confirm",
  applied: "Applied",
  cancelled: "Cancelled",
  expired: "Expired",
};

// The lines of each student: what the detail is now and what it will be.
function Lines({ item }) {
  const { action, students } = item;
  const several = students.length > 1;
  const oneColumn = action === "delete" || action === "insert";
  const value = (v) => (v === null || v === undefined ? <span className="request-none">–</span> : v);
  return (
    <div className={students.length > 6 ? "request-table scrolls" : "request-table"}>
      <table>
        <thead>
          <tr>
            <th>Detail</th>
            {oneColumn ? <th>{action === "delete" ? "Will be deleted" : "Will be saved as"}</th> : (
              <>
                <th>Now</th>
                <th>After</th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {students.map((s) => (
            <FragmentRows key={s.usn}>
              {several && (
                <tr className="request-who">
                  <td colSpan={oneColumn ? 2 : 3}>
                    <strong>{s.name || "(no name)"}</strong> <span className="mono">{s.usn}</span>
                  </td>
                </tr>
              )}
              {s.lines.length === 0 && (
                <tr>
                  <td colSpan={oneColumn ? 2 : 3} className="request-before">
                    No line of this record changes. The change is only marked as undone in the change log.
                  </td>
                </tr>
              )}
              {s.lines.map((line) => (
                <tr key={line.label}>
                  <td className="request-label">{line.label}</td>
                  {action === "delete" ? (
                    <td className="request-before">{value(line.before)}</td>
                  ) : action === "insert" ? (
                    <td className="request-after">{value(line.after)}</td>
                  ) : (
                    <>
                      <td className="request-before">{value(line.before)}</td>
                      <td className="request-after">{value(line.after)}</td>
                    </>
                  )}
                </tr>
              ))}
            </FragmentRows>
          ))}
        </tbody>
      </table>
    </div>
  );
}
const FragmentRows = ({ children }) => <>{children}</>;

// A change that was prepared in the chat. Nothing is written until both steps here are done,
// and the backend checks both again (the tick, the typed words, and that the record is unchanged).
export function RequestCard({ item, onChange, onSay, busyElsewhere }) {
  const [checked, setChecked] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const box = useRef(null);
  const open = item.status === "pending" || item.status === "reviewed";
  const destructive = item.action === "delete";
  const typedRight = typed.replace(/\s+/g, " ").trim().toUpperCase() === item.confirm;

  // Step 2 has just opened: the cursor goes to the box. (Not when an old chat is reopened on a
  // card that was already at step 2: that would pull the page away from where the person is.)
  const statusBefore = useRef(item.status);
  useEffect(() => {
    if (statusBefore.current === "pending" && item.status === "reviewed") box.current?.focus();
    statusBefore.current = item.status;
  }, [item.status]);

  const step = async (name, body) => {
    setBusy(true);
    setProblem("");
    try {
      const { ok, data } = await request(`/api/admin/requests/${item.id}/${name}`, body);
      if (data.request) onChange(data.request);
      if (!ok) setProblem(data.error || "That did not work. Nothing was changed.");
      else if (name === "apply") {
        log.info("change applied", { request: item.id, action: item.action, students: item.students.length });
        window.dispatchEvent(new Event(DATA_CHANGED));
      } else {
        log.info(name === "review" ? "change checked" : "change cancelled", { request: item.id });
      }
    } catch (e) {
      setProblem(e.message);
    } finally {
      setBusy(false);
    }
  };

  const inForce = item.changes?.filter((c) => c.state === "active") || [];
  const undoText = inForce.length === 1 ? `undo change ${inForce[0].id}` : `undo changes ${inForce.map((c) => c.id).join(", ")}`;
  const only = item.students.length === 1 ? item.students[0] : null;
  // An undo or a return to an earlier version is taken back from the Versions list, not from its card.
  const reversible = item.action !== "undo" && item.action !== "restore";

  return (
    <section className={`request ${item.action} ${item.status}`} aria-label={`Request ${item.id}: ${item.title}`}>
      <header className="request-head">
        <span className="request-kind">{KIND[item.action]}</span>
        <div className="request-title">
          <strong>{item.title}</strong>
          {only && (
            <span className="muted">
              {only.name || "(no name)"} · <span className="mono">{only.usn}</span>
            </span>
          )}
        </div>
        <span className="request-step">{STEP[item.status]}</span>
      </header>

      <div className="request-body">
        {item.scope && <p className="request-scope">{item.scope}</p>}
        {item.understood.length > 0 && (
          <div className="chips">
            <span className="muted">Understood as</span>
            {item.understood.map((c) => (
              <span className="chip" key={c}>
                {c}
              </span>
            ))}
          </div>
        )}

        <Lines item={item} />
        {item.students.length > 6 && <p className="muted request-hint">{count(item.students.length, "student")}. Scroll the list to see every line.</p>}

        {item.left_out.length > 0 && (
          <details className="request-left">
            <summary>{count(item.left_out.length, "student")} left out of this request</summary>
            <ul>
              {item.left_out.map((s) => (
                <li key={s.usn}>
                  {s.name} <span className="mono">{s.usn}</span>: {s.why}
                </li>
              ))}
            </ul>
          </details>
        )}

        <div className="request-effects">
          <div>
            <h4>On the dashboard</h4>
            {item.numbers.length > 0 ? (
              <ul className="request-numbers">
                {item.numbers.map((n) => (
                  <li key={n.label}>
                    <span>{n.label}</span>
                    <span className="request-move">
                      {n.before.toLocaleString()} → <strong>{n.after.toLocaleString()}</strong>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p>None of the numbers on the tiles changes.</p>
            )}
            {item.places.length > 0 && <p>Also counted differently in {item.places.join("; ")}.</p>}
            <p className="muted">
              {item.action === "delete"
                ? "The record disappears from the student list, search, chat answers and new exports."
                : "The new values show at once in the student list, the student's panel, search, chat answers and new exports."}
            </p>
          </div>
          {item.notes.length > 0 && (
            <div>
              <h4>{open ? "Before you confirm" : "Worth knowing"}</h4>
              <ul>
                {item.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      <footer className="request-foot">
        {item.status === "pending" && (
          <>
            <label className="request-tick">
              <input type="checkbox" checked={checked} disabled={busy} onChange={(e) => setChecked(e.target.checked)} />
              <span>I have checked every line above, and it is what I want.</span>
            </label>
            <div className="request-actions">
              <button type="button" disabled={!checked || busy} onClick={() => step("review", { checked: true })}>
                Continue to confirm
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => step("cancel", {})}>
                Cancel
              </button>
              <span className="muted">Nothing has been changed yet. Open until {clock(item.expires_at)}.</span>
            </div>
          </>
        )}
        {item.status === "reviewed" && (
          <>
            <label className="request-type" htmlFor={`confirm-${item.id}`}>
              To {destructive ? "delete" : "write this"}, type <code>{item.confirm}</code>
            </label>
            <div className="request-actions">
              <input
                id={`confirm-${item.id}`}
                ref={box}
                className="request-input"
                value={typed}
                autoComplete="off"
                spellCheck={false}
                placeholder="Type the words shown above"
                disabled={busy}
                onChange={(e) => setTyped(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && typedRight && !busy) step("apply", { confirm: typed });
                }}
              />
              <button type="button" className={destructive ? "danger" : undefined} disabled={!typedRight || busy} onClick={() => step("apply", { confirm: typed })}>
                {busy ? "Writing…" : destructive ? "Delete from the database" : "Apply to the database"}
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => step("cancel", {})}>
                Cancel
              </button>
            </div>
            <span className="muted">Still nothing has been changed. Open until {clock(item.expires_at)}.</span>
          </>
        )}
        {item.status === "applied" && (
          <>
            <p className="request-done">
              <Icon name="check" size={16} strokeWidth={2.4} />
              <span>
                Written to the database on {dayAndClock(item.closed_at)}.{" "}
                {item.version ? `The data is now at version ${item.version}. ` : ""}
                {item.action === "restore"
                  ? "The versions in between stay in the history, and can be brought back the same way."
                  : item.action === "undo"
                  ? "The earlier change is marked as undone in the change log."
                  : item.changes.length === 1
                    ? `It is change ${item.changes[0].id} in the change log.`
                    : `They are changes ${item.changes[0]?.id} to ${item.changes.at(-1)?.id} in the change log.`}
              </span>
            </p>
            <div className="request-actions">
              {reversible && inForce.length > 0 && (
                <button type="button" className="secondary" disabled={busyElsewhere} onClick={() => onSay(undoText)} title="Prepares the undo as a new request, with the same two confirmations">
                  Undo this…
                </button>
              )}
              {reversible && item.changes.length > 0 && inForce.length === 0 && <span className="muted">This has since been undone.</span>}
              {item.backup && <span className="muted">Backup that covers this version: {item.backup}</span>}
            </div>
          </>
        )}
        {item.status === "cancelled" && <p className="request-closed">Cancelled. Nothing was changed.{item.note ? ` ${item.note.replace(/\s*Nothing was changed\./, "")}` : ""}</p>}
        {item.status === "expired" && <p className="request-closed">This request was not confirmed in time and is void. Nothing was changed. Ask again if it is still wanted.</p>}
        {problem && <p className="error">{problem}</p>}
      </footer>
    </section>
  );
}

// ---------------------------------------------------------------- rules and change log

function useLoaded(url) {
  const [state, setState] = useState({ data: null, error: "" });
  useEffect(() => {
    let live = true;
    request(url).then(
      ({ ok, data }) => live && setState(ok ? { data, error: "" } : { data: null, error: data.error || "This could not be loaded." }),
      (e) => live && setState({ data: null, error: e.message })
    );
    return () => {
      live = false;
    };
  }, [url]);
  return state;
}

const RULE_SECTIONS = [
  ["can", "What can be changed", "ok"],
  ["cannot", "What cannot be changed", "no"],
  ["steps", "How a change goes through", "steps"],
  ["dashboard", "Does it affect the dashboard?", ""],
  ["safety", "What keeps it safe", ""],
];

export function Rules({ onExample }) {
  const { data, error } = useLoaded("/api/admin/rules");
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  return (
    <div className="rules">
      {RULE_SECTIONS.map(([key, title, tone]) => {
        const List = key === "steps" ? "ol" : "ul";
        return (
          <section key={key} className={tone ? `rules-part ${tone}` : "rules-part"}>
            <h3>{title}</h3>
            <List>
              {data.rules[key].map((line) => (
                <li key={line}>{line}</li>
              ))}
            </List>
          </section>
        );
      })}
      <section className="rules-part">
        <h3>How to say it</h3>
        <div className="rules-examples">
          {data.rules.examples.map((line) => (
            <button type="button" className="secondary rules-example" key={line} onClick={() => onExample(line)} title="Put this in the message box to edit">
              {line}
            </button>
          ))}
        </div>
        <p className="muted">The USNs in these examples are made up. Clicking one puts it in the message box for you to edit; it is not sent.</p>
      </section>
    </div>
  );
}

const STATE = { active: "In force", undone: "Undone", superseded: "Replaced by the spreadsheets" };

function ChangeLog({ onSay }) {
  const { data, error } = useLoaded("/api/admin/changes?limit=100");
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (!data.changes.length) return <p className="muted">No change has been made in admin mode yet. Every change that is written will be listed here, with what it replaced.</p>;
  return (
    <>
      <div className="window-top">
        <p className="muted">
          {data.total > data.changes.length ? `The newest ${data.changes.length} of ${count(data.total, "change")}.` : `${count(data.total, "change")}, newest first.`} Undo and redo are requests like any
          other: each shows what it would do and asks for the two confirmations. The newest change to a student comes off first.
        </p>
        <a className="window-link" href="/api/admin/changes.csv" download title="The whole change log as a file that opens in Excel">
          <Icon name="download" size={15} />
          Download the log
        </a>
      </div>
      <div className="request-table scrolls tall">
        <table>
          <thead>
            <tr>
              <th>Change</th>
              <th>Version</th>
              <th>When</th>
              <th>Student</th>
              <th>What changed</th>
              <th>State</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.changes.map((c) => (
              <tr key={c.id}>
                <td className="mono">{c.id}</td>
                <td className="mono">{c.version ?? "–"}</td>
                <td className="nowrap">{dayAndClock(c.applied_at)}</td>
                <td>
                  {c.student_name} <span className="mono">{c.usn}</span>
                </td>
                <td className="log-what">{c.summary}</td>
                <td className="nowrap">
                  <span className={`log-state ${c.state}`} title={c.state_note || undefined}>
                    {STATE[c.state] || c.state}
                  </span>
                </td>
                <td className="nowrap">
                  {c.can_undo && (
                    <button type="button" className="mini" onClick={() => onSay(`undo change ${c.id}`)}>
                      Undo…
                    </button>
                  )}
                  {c.can_redo && (
                    <button type="button" className="mini" onClick={() => onSay(`redo change ${c.id}`)} title="Do this change again, as a new request">
                      Redo…
                    </button>
                  )}
                  {c.state === "active" && !c.can_undo && <span className="muted" title="A newer change to this student has to be undone first">Not the newest</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

const VERSION_KIND = { update: "Change", insert: "Student added", delete: "Deletion", undo: "Undo", restore: "Went back" };

// Every request that was written is a version of the data. Any of them can be brought back.
function Versions({ onSay }) {
  const { data, error } = useLoaded("/api/admin/versions");
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  return (
    <>
      <p className="muted">
        The data is at <strong>version {data.current}</strong>. Each change that is written makes the next version; version 0 is the data as the spreadsheets gave it. “Go back” prepares a
        request that shows every line it would put back and asks for the two confirmations. Going back is itself a new version, so nothing is erased and you can go forward again.
      </p>
      <div className="request-table scrolls tall">
        <table>
          <thead>
            <tr>
              <th>Version</th>
              <th>When</th>
              <th>Kind</th>
              <th>What</th>
              <th>Backup that covers it</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.versions.map((v) => (
              <tr key={v.version}>
                <td className="mono">{v.version}</td>
                <td className="nowrap">{dayAndClock(v.applied_at)}</td>
                <td className="nowrap">{VERSION_KIND[v.action] || v.action}</td>
                <td className="log-what">{v.students > 1 ? `${v.title}: ${v.what}` : v.what || v.title}</td>
                <td className="log-file">{v.backup || "–"}</td>
                <td className="nowrap">
                  {v.version === data.current ? (
                    <span className="log-state active">Now</span>
                  ) : (
                    <button type="button" className="mini" onClick={() => onSay(`restore version ${v.version}`)}>
                      Go back…
                    </button>
                  )}
                </td>
              </tr>
            ))}
            <tr>
              <td className="mono">0</td>
              <td>–</td>
              <td className="nowrap">As imported</td>
              <td className="log-what">The data as the spreadsheets gave it, with no admin change.</td>
              <td>–</td>
              <td className="nowrap">
                {data.current === 0 ? (
                  <span className="log-state active">Now</span>
                ) : (
                  <button type="button" className="mini" onClick={() => onSay("restore version 0")}>
                    Go back…
                  </button>
                )}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </>
  );
}

// Full copies of the database, and the journal kept outside it.
function Backups() {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState({ text: "", bad: false });
  useEffect(() => {
    let live = true;
    request("/api/admin/backups").then(
      ({ ok, data: d }) => live && (ok ? setData(d) : setNote({ text: d.error || "The backups could not be listed.", bad: true })),
      (e) => live && setNote({ text: e.message, bad: true })
    );
    return () => {
      live = false;
    };
  }, []);
  const backUp = async () => {
    setBusy(true);
    setNote({ text: "", bad: false });
    try {
      const { ok, data: d } = await request("/api/admin/backups", {});
      if (ok) {
        setData((old) => ({ ...old, backups: d.backups }));
        setNote({ text: `Saved as ${d.made}. It holds the data at version ${d.version}, with the whole change log.`, bad: false });
        log.info("backup made on request");
      } else setNote({ text: d.error || "The backup could not be made.", bad: true });
    } catch (e) {
      setNote({ text: e.message, bad: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="window-top">
        <p className="muted">
          A full copy of the database is saved before the first change of each day, and before every deletion, every change to more than one student and every return to an earlier
          version. Each copy holds the data and the whole change log as they were at that moment.
        </p>
        <button type="button" disabled={busy || !data} onClick={backUp}>
          {busy ? "Saving…" : "Back up now"}
        </button>
      </div>
      {note.text && <p className={note.bad ? "error" : "window-ok"}>{note.text}</p>}
      {!data && !note.bad && <p className="muted">Loading…</p>}
      {data && (
        <>
          <div className="request-table scrolls">
            <table>
              <thead>
                <tr>
                  <th>File</th>
                  <th>Made</th>
                  <th>Size</th>
                  <th>Made by</th>
                </tr>
              </thead>
              <tbody>
                {data.backups.length === 0 && (
                  <tr>
                    <td colSpan={4} className="request-before">
                      No backup yet.
                    </td>
                  </tr>
                )}
                {data.backups.map((b) => (
                  <tr key={b.name}>
                    <td className="log-file">{b.name}</td>
                    <td className="nowrap">{dayAndClock(b.made_at)}</td>
                    <td className="nowrap">{(b.bytes / 1048576).toFixed(1)} MB</td>
                    <td className="nowrap">{b.by_admin_mode ? "Admin mode" : "By hand"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="window-notes">
            <p>
              <strong>Where they are.</strong> The copies are in <code>{data.folder}</code> on this computer. Nothing deletes them, so clear out old ones yourself when the folder grows. The
              journal, one line per version, is <code>{data.journal}</code>: it is kept outside the database so that the record of what was done survives even if the database file is lost.
            </p>
            <p>
              <strong>To put a whole copy back.</strong> Stop the app, copy the file over <code>backend/data/alumni.db</code>, delete <code>alumni.db-wal</code> and{" "}
              <code>alumni.db-shm</code> next to it, and start the app. That returns the data and the change log to that moment. For taking back a few changes, use the Versions tab instead:
              it needs no file copying and is itself recorded.
            </p>
          </div>
        </>
      )}
    </>
  );
}

const TABS = [
  ["rules", "Rules"],
  ["log", "Change log"],
  ["versions", "Versions"],
  ["backups", "Backups"],
];

function AdminWindow({ tab, onTab, onClose, onSay, onExample }) {
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // a button in the window that sends a chat message also closes the window, so the request shows
  const say = (line) => {
    onSay(line);
    onClose();
  };
  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal admin-window" role="dialog" aria-modal="true" aria-label="Admin mode: rules, change log, versions and backups">
        <div className="modal-head">
          <nav className="tabs">
            {TABS.map(([key, label]) => (
              <button type="button" key={key} className={tab === key ? "tab on" : "tab"} onClick={() => onTab(key)}>
                {label}
              </button>
            ))}
          </nav>
          <button type="button" className="secondary" onClick={onClose}>
            Close <Icon name="close" size={14} />
          </button>
        </div>
        <div className="modal-body">
          {tab === "rules" && (
            <Rules
              onExample={(line) => {
                onExample(line);
                onClose();
              }}
            />
          )}
          {tab === "log" && <ChangeLog onSay={say} />}
          {tab === "versions" && <Versions onSay={say} />}
          {tab === "backups" && <Backups />}
        </div>
      </div>
    </div>
  );
}

// The strip under the chat header while admin mode is on.
export function AdminBar({ onSay, onExample }) {
  const [tab, setTab] = useState(null); // which tab of the window is open, or null
  return (
    <div className="admin-bar" role="note">
      <ShieldIcon size={17} />
      <span className="admin-bar-text">
        <strong>Admin mode.</strong> Chats here can change the alumni data. Every change is shown first, needs two confirmations, and becomes a version you can go back from.
      </span>
      <button type="button" className="secondary" onClick={() => setTab("rules")}>
        Rules
      </button>
      <button type="button" className="secondary" onClick={() => setTab("log")}>
        Change log
      </button>
      <button type="button" className="secondary" onClick={() => setTab("versions")}>
        Versions
      </button>
      <button type="button" className="secondary" onClick={() => setTab("backups")}>
        Backups
      </button>
      {tab && <AdminWindow tab={tab} onTab={setTab} onClose={() => setTab(null)} onSay={onSay} onExample={onExample} />}
    </div>
  );
}

// What a new admin chat shows before the first message.
const STARTERS = ["change phone of 1RVU22CSE001 to 9876543210", "set status of 1RVU22CSE001 to graduated and graduation year to 2026", "add student 1RVU25CSE999 Asha Rao, phone 9876543210", "delete student 1RVU22CSE001"];

export function AdminEmpty({ onExample }) {
  return (
    <div className="chat-empty admin-empty">
      <span className="empty-mark">
        <ShieldIcon size={24} />
      </span>
      <h2>Change the data, carefully</h2>
      <p className="muted">
        Say what should change, with the student's USN. The app shows every line now and after, and which dashboard numbers move. It writes only after you
        tick that you checked it and then type the confirmation words. Searching works here as in any chat.
      </p>
      <div className="admin-starters">
        {STARTERS.map((line) => (
          <button type="button" className="secondary rules-example" key={line} onClick={() => onExample(line)} title="Put this in the message box to edit">
            {line}
          </button>
        ))}
      </div>
      <p className="muted">
        These USNs are made up: clicking one only fills the message box. Type <code>rules</code> for what can and cannot be changed, <code>change log</code> for
        what was changed, and <code>undo change 3</code> to take a change back.
      </p>
    </div>
  );
}
