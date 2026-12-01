import { Fragment, useEffect, useRef, useState } from "react";
import Markdown, { CopyButton, DataTable } from "./Markdown.jsx";
import ChatList, { Menu } from "./ChatList.jsx";
import ResultPanel from "./ResultPanel.jsx";
import Icon from "./Icon.jsx";
import { createLogger } from "../logger.js";
import { ACCEPT, defaultQuestion, readAttachment } from "../attachments.js";
import { useVoice, voiceSupported } from "../voice.js";
import { AdminBar, AdminEmpty, RequestCard, ShieldIcon } from "./Admin.jsx";

const log = createLogger("chat");

// ---------------------------------------------------------------- talking to the backend

async function api(url, options = {}) {
  let res;
  try {
    res = await fetch(url, { ...options, headers: options.body ? { "Content-Type": "application/json" } : undefined });
  } catch (e) {
    if (e.name === "AbortError") throw e; // stopped by the person
    throw new Error("The app's backend is not reachable.");
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Sends a question and calls onEvent for each piece the backend sends back.
async function streamChat(body, signal, onEvent) {
  let res;
  try {
    res = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw new Error("The app's backend is not reachable.");
  }
  if (!res.ok || !res.body) {
    const detail = await res.json().catch(() => ({}));
    throw new Error(detail.error || `Request failed (${res.status})`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const part = JSON.parse(line.replace(/^data:\s*/, "")); // server-sent events: "data: {...}"
      if (part.error) throw new Error(part.error);
      onEvent(part);
    }
  }
}

// Which saved chat was open, so a reload comes back to it. Only the number is kept.
// Normal chats and admin chats are two separate lists, so each remembers its own open chat.
const OPEN_KEY = "alumni.openChat";
const openKey = (admin) => (admin ? `${OPEN_KEY}.admin` : OPEN_KEY);
const rememberOpen = (id, admin = false) => {
  try {
    if (id) localStorage.setItem(openKey(admin), String(id));
    else localStorage.removeItem(openKey(admin));
  } catch {
    // storage is blocked: the page simply opens on a new chat
  }
};
const lastOpen = (admin = false) => {
  try {
    return Number(localStorage.getItem(openKey(admin))) || null;
  } catch {
    return null;
  }
};
// Whether the page was left in admin mode, so a reload comes back to the same list.
const MODE_KEY = "alumni.adminMode";
const wasAdmin = () => {
  try {
    return localStorage.getItem(MODE_KEY) === "on";
  } catch {
    return false;
  }
};
const rememberMode = (admin) => {
  try {
    if (admin) localStorage.setItem(MODE_KEY, "on");
    else localStorage.removeItem(MODE_KEY);
  } catch {
    // storage is blocked: the page opens in the normal mode next time
  }
};

const fromRow = (m) => ({
  key: `m${m.id}`,
  id: m.id,
  role: m.role,
  content: m.content,
  status: m.status,
  stats: m.tokens ? { tokens: m.tokens, seconds: m.seconds } : null,
  lookup: m.lookup || null, // on a question: what the database returned for it
  files: m.files || null, // on a question: what was attached (names only; a picture itself is not kept)
  request: m.request || null, // on an answer in an admin chat: the change it prepared, as it stands now
  ask: m.ask || null, // on an answer: the question the app put to the person, with the options to pick from
});

// Opens the browser's print window with only this conversation on the page ("Save as PDF").
function savePdf(container, title) {
  const root = document.createElement("div");
  root.id = "print-root";
  const head = document.createElement("div");
  head.className = "print-head";
  head.textContent = `Alumni · Chat with AI · ${new Date().toLocaleString()}`;
  const name = document.createElement("p");
  name.className = "print-question";
  name.textContent = title;
  root.append(head, name);
  for (const node of container.querySelectorAll(":scope > .msg, :scope > .lookup, :scope > .fold, :scope > .request")) {
    const copy = node.cloneNode(true);
    copy.querySelectorAll("details").forEach((d) => (d.open = true));
    if (copy.tagName === "DETAILS") copy.open = true;
    copy.querySelectorAll("button, .msg-actions").forEach((b) => b.remove());
    root.append(copy);
  }
  document.body.append(root);
  const cleanup = () => {
    root.remove();
    window.removeEventListener("afterprint", cleanup);
  };
  window.addEventListener("afterprint", cleanup);
  window.print();
}

// ---------------------------------------------------------------- pieces of an answer

// Options the app offers: the readings of a question it could not choose between, or other
// ways to take a question it has answered. Picking one sends it as the next message.
function Choices({ title, options, state, onPick, disabled }) {
  return (
    <div className="choices">
      {title && <span className="muted choices-title">{title}</span>}
      {options.map((option) => (
        <button type="button" className="secondary choice" key={option.label} disabled={disabled} onClick={() => onPick(option.label, { state, decide: option.decide, question: option.question })}>
          <span>{option.label}</span>
          {option.detail && <span className="muted">{option.detail}</span>}
        </button>
      ))}
    </div>
  );
}

// What the app found in the database for a question, as it appears inside the chat: how the
// question was read and the first few rows. The whole table, the query and the settings open
// in the panel beside the chat.
function Lookup({ lookup, onOpen, onPick, busy }) {
  const page = lookup.page;
  const headline = page.headline || `${Number(page.total || 0).toLocaleString()} ${page.kind === "groups" ? "groups" : "matches"}`;
  return (
    <div className="lookup">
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
      {page.rows.length > 0 && <DataTable columns={page.columns} rows={page.rows} plain />}
      <div className="lookup-foot">
        {lookup.reading && (
          <button type="button" className="secondary open-table" onClick={onOpen} title="Open the whole table beside the chat">
            <Icon name="table" size={15} />
            {page.more ? "Open the full table" : "Open in the side panel"}
          </button>
        )}
        <span className="muted">
          {page.more && page.rows.length > 0 ? `First ${page.rows.length} of ${headline}` : headline} · {page.ms} ms
        </span>
      </div>
      {page.tried && <p className="muted lookup-more">{page.tried}.</p>}
      {page.suggestions?.length > 0 && onPick && (
        <Choices title={page.total === 0 ? "What would find someone:" : "Not what you meant?"} options={page.suggestions} state={page.state} onPick={onPick} disabled={busy} />
      )}
    </div>
  );
}

// One answer: plain Markdown in `content`.
function Answer({ msg, waiting, onPick, canPick }) {
  const settled = msg.status !== "streaming" && msg.content;
  return (
    <div className="msg ai">
      <div className="answer">
        <Markdown text={msg.content} />
      </div>
      {msg.status === "streaming" && !msg.content && <p className="muted waiting">{waiting || "Thinking…"}</p>}
      {msg.status === "stopped" && <p className="muted">{msg.content ? "Stopped before the answer was finished." : "Stopped."}</p>}
      {msg.error && <p className="error">{msg.error}</p>}
      {msg.ask && <Choices options={msg.ask.options} state={msg.ask.state} onPick={onPick} disabled={!canPick} />}
      {settled && (
        <div className="msg-actions">
          <CopyButton text={msg.content} />
          {msg.status === "database" && <span className="muted">Answered from the database</span>}
          {msg.status === "question" && <span className="muted">Pick one, or ask again in other words</span>}
          {msg.status === "admin" && <span className="muted">Written by the app, not by the model</span>}
          {msg.stats?.seconds > 0 && (
            <span className="muted">
              {msg.stats.tokens} tokens in {msg.stats.seconds.toFixed(1)} s
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// Where the model's own view of the chat starts: everything above is a summary to it.
function Fold({ summary, continued }) {
  return (
    <details className="fold">
      <summary>
        {continued
          ? "This chat continues an earlier one. The model starts from a summary of it."
          : "The model now works from a summary of everything above this line."}
        <span className="link">Show summary</span>
      </summary>
      <Markdown text={summary} />
    </details>
  );
}

// How much of what the model can hold this chat is using.
function Memory({ context }) {
  if (!context?.used) return null;
  const percent = Math.min(100, Math.round((context.used / context.limit) * 100));
  const compressAt = Math.round((context.compress_at / context.limit) * 100);
  return (
    <span
      className={context.used >= context.compress_at ? "memory high" : "memory"}
      title={`The model is holding about ${context.used.toLocaleString()} of ${context.limit.toLocaleString()} tokens for this chat. At ${compressAt}% the older messages are compressed into a summary automatically.`}
    >
      <span className="memory-bar">
        <span style={{ width: `${percent}%` }} />
      </span>
      {percent}% of memory used
    </span>
  );
}

const MODEL_TEXT = {
  loading: "LFM3-1.7B · loading…",
  ready: "LFM3-1.7B · ready",
  down: "Model not reachable · retry",
};

// ---------------------------------------------------------------- the chat page

export default function Chat({ hidden }) {
  const [chats, setChats] = useState(null); // saved chats (null while loading)
  const [chat, setChat] = useState(null); // the open saved chat, or null before anything is saved
  const [temporary, setTemporary] = useState(false);
  // Admin mode: its own list of chats, in which a message can prepare a change to the data.
  const [admin, setAdmin] = useState(wasAdmin);
  const [tempContext, setTempContext] = useState(null);
  const [forgotten, setForgotten] = useState(0); // temporary chat: messages the model can no longer see
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(""); // "", "reply", "compress", "continue"
  const [waiting, setWaiting] = useState(""); // what the model is doing before the first words arrive
  const [problem, setProblem] = useState("");
  const [model, setModel] = useState("loading");
  const [listOpen, setListOpen] = useState(false); // narrow screens only
  const [panel, setPanel] = useState(null); // the result open beside the chat: { key, question, lookup }
  const [attached, setAttached] = useState([]); // files and pictures waiting to go with the next message
  const [dragging, setDragging] = useState(false);
  const picker = useRef(null);
  // Voice typing: what was in the box before speaking, and the phrases recognised so far.
  const heard = useRef({ before: "", settled: "" });
  const voice = useVoice((text, final) => {
    const h = heard.current;
    if (final && text.trim()) h.settled = [h.settled, text.trim()].filter(Boolean).join(" ");
    setInput([h.before, h.settled, final ? "" : text.trim()].filter(Boolean).join(" "));
  });
  const toggleVoice = () => {
    if (voice.state === "idle") heard.current = { before: input.trim(), settled: "" };
    voice.toggle();
  };

  // Read the files chosen, dropped or pasted. Nothing leaves the page until the message is sent.
  const addFiles = async (list) => {
    const files = [...list].slice(0, 6);
    if (!files.length) return;
    setProblem("");
    const results = await Promise.allSettled(files.map(readAttachment));
    const read = results.filter((r) => r.status === "fulfilled").flatMap((r) => r.value); // a scanned PDF gives one picture per page
    const failed = results.filter((r) => r.status === "rejected").map((r) => r.reason.message);
    setAttached((a) => [...a, ...read].slice(0, 6));
    if (failed.length) setProblem(failed.join(" "));
    if (read.length) log.info("files attached", { pictures: read.filter((a) => a.kind === "image").length, files: read.filter((a) => a.kind === "text").length });
    box.current?.focus();
  };
  const abort = useRef(null);
  const scroller = useRef(null);
  const stick = useRef(true); // keep the newest text in view unless the user scrolled up
  const box = useRef(null);
  const nextKey = useRef(1);

  const context = temporary ? tempContext : chat?.context;
  const title = temporary ? "Temporary chat" : chat?.title || (admin ? "New admin chat" : "New chat");

  const loadModel = () => {
    setModel("loading");
    api("/api/chat/warm", { method: "POST" }).then(
      (d) => {
        setModel("ready");
        log.info("model ready", { seconds: d.seconds?.toFixed(1) });
      },
      (e) => {
        setModel("down");
        log.warn("model could not be loaded", { reason: e.message });
      }
    );
  };

  const showChat = (opened, rows) => {
    setTemporary(false);
    setPanel(null);
    setChat(opened);
    setMessages(rows.map(fromRow));
    setForgotten(0);
    setProblem("");
    setListOpen(false);
    stick.current = true;
    rememberOpen(opened.id, opened.mode === "admin");
  };

  const openChat = async (id) => {
    abort.current?.abort(); // an answer still being written is stopped; what was written is kept
    try {
      const d = await api(`/api/chats/${id}`);
      showChat(d.chat, d.messages);
    } catch (e) {
      setProblem(e.message);
    }
  };

  const startNew = (asTemporary) => {
    abort.current?.abort();
    setTemporary(asTemporary);
    setPanel(null);
    setChat(null);
    setMessages([]);
    setTempContext(null);
    setForgotten(0);
    setProblem("");
    setListOpen(false);
    rememberOpen(null, admin);
    box.current?.focus();
  };

  // Admin mode has its own list of chats. Switching leaves the open chat (it stays saved in its
  // own list) and shows the other list; the effect below loads it.
  const switchMode = (next) => {
    abort.current?.abort();
    setTemporary(false); // there are no temporary admin chats: every request stays on record
    setPanel(null);
    setChat(null);
    setMessages([]);
    setTempContext(null);
    setForgotten(0);
    setProblem("");
    setListOpen(false);
    rememberMode(next);
    setAdmin(next);
    log.info(next ? "admin mode opened" : "admin mode left");
    box.current?.focus();
  };

  // On opening the page: load the model.
  useEffect(() => {
    loadModel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // On opening the page, and again when the mode changes: list that mode's chats and reopen the last one.
  useEffect(() => {
    let live = true;
    setChats(null);
    api(`/api/chats?mode=${admin ? "admin" : "normal"}`).then(
      (d) => {
        if (!live) return;
        setChats(d.chats);
        const last = lastOpen(admin);
        if (last && d.chats.some((c) => c.id === last)) openChat(last);
      },
      (e) => live && setProblem(e.message)
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [admin]);

  useEffect(() => {
    if (stick.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [messages, hidden, waiting]);

  // grow the message box with its text
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [input, hidden]);

  // Put a chat at the top of the list (new, or just used).
  const listFirst = (c) =>
    setChats((list) => [{ id: c.id, title: c.title, updated_at: c.updated_at, archived: c.archived }, ...(list || []).filter((x) => x.id !== c.id)]);
  const listUpdate = (c) => setChats((list) => (list || []).map((x) => (x.id === c.id ? { ...x, title: c.title, archived: c.archived } : x)));

  // `said` is a message sent by a button (for example "undo change 3" from a request card) instead
  // of from the message box: what is typed in the box, and anything attached, then stays where it is.
  // `pick` is set when the button was one of the app's options: it says which question the pick answers.
  const send = async (said, pick = null) => {
    const fromBox = typeof said !== "string";
    const text = fromBox ? input.trim() || (attached.length ? defaultQuestion(attached) : "") : said.trim();
    if (!text || busy) return;
    if (voice.state !== "idle") voice.stop();
    const sending = fromBox ? attached : [];
    const files = sending.map((a) => (a.kind === "image" ? { name: a.name, kind: a.kind, data: a.data } : { name: a.name, kind: a.kind, text: a.text, cut: a.cut }));
    // A temporary chat lives only on this page, so what was attached earlier travels with each
    // message: every file's text, and the pictures of the latest message that had any.
    const lastWithPicture = messages.findLastIndex((m) => m.sentFiles?.some((f) => f.kind === "image"));
    const userKey = `l${nextKey.current++}`;
    const replyKey = `l${nextKey.current++}`;
    const body = temporary
      ? {
          temporary: true,
          // a temporary chat lives only on this page, so earlier database results travel with it
          messages: [
            ...messages
              .map((m, i) => ({ role: m.role, content: m.content, lookup: m.lookupState, attachments: m.sentFiles?.filter((f) => f.kind === "text" || i === lastWithPicture) }))
              .filter((m) => m.content),
            { role: "user", content: text, attachments: files },
          ],
          pick: pick || undefined,
        }
      : { chatId: chat?.id ?? null, text, attachments: files, mode: admin ? "admin" : undefined, pick: pick || undefined }; // the mode only counts for a new chat
    setMessages((m) => [...m, { key: userKey, role: "user", content: text, files: sending.map(({ name, kind, preview, cut }) => ({ name, kind, preview, cut })), sentFiles: temporary ? files : undefined }, { key: replyKey, role: "assistant", content: "", status: "streaming" }]);
    if (fromBox) {
      setInput("");
      setAttached([]);
    }
    setBusy("reply");
    setWaiting("");
    setProblem("");
    stick.current = true;

    const controller = new AbortController();
    abort.current = controller;
    const patch = (key, change) => setMessages((m) => m.map((x) => (x.key === key ? change(x) : x)));
    // Sizes and timings only: the question and the answer are never logged.
    const started = performance.now();
    const seconds = () => ((performance.now() - started) / 1000).toFixed(1);
    let firstPieceAt = null;
    log.info("question sent", { chars: text.length, kind: temporary ? "temporary" : chat ? "saved" : "new" });
    try {
      await streamChat(body, controller.signal, (part) => {
        if (part.chat) {
          setChat(part.chat);
          listFirst(part.chat);
          rememberOpen(part.chat.id, part.chat.mode === "admin");
        }
        if (part.request) {
          // A change was prepared: its card goes under this answer. An older card in this chat that
          // was still waiting is closed, as the backend has already done.
          setMessages((m) =>
            m.map((x) =>
              x.key === replyKey
                ? { ...x, request: part.request }
                : ["pending", "reviewed"].includes(x.request?.status)
                  ? { ...x, request: { ...x.request, status: "cancelled", note: "Replaced by a newer request." } }
                  : x
            )
          );
        }
        if (part.userMessageId) patch(userKey, (x) => ({ ...x, id: part.userMessageId }));
        if (part.lookup) {
          patch(userKey, (x) => ({ ...x, lookup: part.lookup, lookupState: part.lookupState }));
          if (part.lookup.page.more && window.innerWidth >= 1100) setPanel({ key: userKey, question: text, lookup: part.lookup });
        }
        if (part.clarify) patch(replyKey, (x) => ({ ...x, ask: part.clarify }));
        // another way to read the question turned up after the answer was sent
        if (part.suggestions) patch(userKey, (x) => (x.lookup ? { ...x, lookup: { ...x.lookup, page: { ...x.lookup.page, suggestions: part.suggestions, state: part.state } } } : x));
        if (part.status === "compressing") setWaiting("Compressing the older messages so this chat can continue…");
        if (part.status === "looking") setWaiting("Looking at the picture. This takes about half a minute…");
        if (part.status === "reading") setWaiting(`Re-reading this chat (about ${Math.max(part.seconds, 1)} s)…`);
        if (part.forgotten) setForgotten(part.forgotten);
        if (part.delta) {
          if (firstPieceAt === null) firstPieceAt = seconds();
          patch(replyKey, (x) => ({ ...x, content: x.content + part.delta }));
        }
        if (part.done) {
          patch(replyKey, (x) => ({
            ...x,
            id: part.messageId,
            status: part.fromAdmin ? "admin" : part.asked ? "question" : part.fromDatabase ? "database" : "done",
            stats: part.fromDatabase || part.fromAdmin ? null : { tokens: part.tokens, seconds: part.seconds },
          }));
          if (!part.chat) setTempContext(part.context);
          log.info("reply finished", { seconds: seconds(), first_piece_after: firstPieceAt, tokens: part.tokens, from: part.fromAdmin ? "admin" : part.fromDatabase ? "database" : "model" });
        }
      });
      patch(replyKey, (x) => (x.status === "streaming" ? { ...x, status: "stopped" } : x)); // ended without a finish
    } catch (e) {
      if (e.name === "AbortError") {
        patch(replyKey, (x) => ({ ...x, status: "stopped" }));
        log.info("reply stopped by the user", { seconds: seconds() });
      } else {
        patch(replyKey, (x) => ({ ...x, status: "error", error: e.message }));
        log.error("chat failed", { seconds: seconds(), reason: e.message });
      }
    } finally {
      setBusy("");
      setWaiting("");
      if (abort.current === controller) abort.current = null;
    }
  };

  // ---- actions on a saved chat

  const rename = async (id, name) => {
    try {
      const d = await api(`/api/chats/${id}`, { method: "PATCH", body: JSON.stringify({ title: name }) });
      listUpdate(d.chat);
      if (chat?.id === id) setChat(d.chat);
    } catch (e) {
      setProblem(e.message);
    }
  };

  const archive = async (id, archived) => {
    try {
      const d = await api(`/api/chats/${id}`, { method: "PATCH", body: JSON.stringify({ archived }) });
      listUpdate(d.chat);
      if (chat?.id === id) setChat(d.chat);
      log.info(archived ? "chat archived" : "chat unarchived");
    } catch (e) {
      setProblem(e.message);
    }
  };

  const remove = async (target) => {
    if (!window.confirm(`Delete “${target.title}”?\n\nThe chat and all its messages are removed for good. This cannot be undone.`)) return;
    try {
      if (chat?.id === target.id) abort.current?.abort();
      await api(`/api/chats/${target.id}`, { method: "DELETE" });
      setChats((list) => (list || []).filter((x) => x.id !== target.id));
      if (chat?.id === target.id) startNew(false);
      log.info("chat deleted");
    } catch (e) {
      setProblem(e.message);
    }
  };

  const compressNow = async () => {
    setBusy("compress");
    setProblem("");
    const controller = new AbortController();
    abort.current = controller; // so Stop and Esc end this too
    try {
      const d = await api(`/api/chats/${chat.id}/compress`, { method: "POST", signal: controller.signal });
      setChat(d.chat);
      log.info("chat compressed on request");
    } catch (e) {
      if (e.name !== "AbortError") setProblem(e.message);
    } finally {
      setBusy("");
      if (abort.current === controller) abort.current = null;
    }
  };

  const continueInNew = async () => {
    setBusy("continue");
    setProblem("");
    const controller = new AbortController();
    abort.current = controller;
    try {
      const d = await api(`/api/chats/${chat.id}/continue`, { method: "POST", signal: controller.signal });
      listFirst(d.chat);
      showChat(d.chat, []);
      log.info("chat continued in a new one");
    } catch (e) {
      if (e.name !== "AbortError") setProblem(e.message);
    } finally {
      setBusy("");
      if (abort.current === controller) abort.current = null;
    }
  };

  // A normal chat can be made an admin chat, with everything said in it. There is no way back.
  const convert = async (target) => {
    const sure = window.confirm(
      `Convert “${target.title}” to an admin chat?\n\nIt moves to the admin mode list with all its messages, and can then prepare changes to the data.\n\nThis cannot be turned back: an admin chat never becomes a normal chat again.`
    );
    if (!sure) return;
    try {
      const d = await api(`/api/chats/${target.id}/admin`, { method: "POST" });
      rememberOpen(d.chat.id, true); // admin mode opens on this chat
      switchMode(true);
      log.info("chat converted to an admin chat");
    } catch (e) {
      setProblem(e.message);
    }
  };

  // A request card reports its new state (checked, applied, cancelled) after each step.
  const setRequest = (key, updated) => setMessages((m) => m.map((x) => (x.key === key ? { ...x, request: updated } : x)));
  const fillBox = (line) => {
    setInput(line);
    box.current?.focus();
  };

  // Esc stops whatever is running: an answer, a picture being read, compressing, a summary.
  useEffect(() => {
    if (!busy || hidden) return;
    const onEscape = (e) => {
      if (e.key !== "Escape" || document.querySelector(".menu-list, .result-panel.full, .overlay")) return; // Esc closes those first
      abort.current?.abort();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [busy, hidden]);

  const onKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  const hasMessages = messages.length > 0;
  const menuItems = [
    chat && { label: "Compress now", disabled: Boolean(busy), run: compressNow },
    chat && { label: "Continue in a new chat", disabled: Boolean(busy) || !hasMessages, run: continueInNew },
    { label: "Save as PDF", disabled: !hasMessages, run: () => savePdf(scroller.current, title) },
    chat && !admin && { label: "Convert to admin chat", disabled: Boolean(busy), run: () => convert(chat) },
    chat && { label: chat.archived ? "Unarchive" : "Archive", run: () => archive(chat.id, !chat.archived) },
    chat && { label: "Delete", danger: true, run: () => remove(chat) },
  ];

  return (
    <main className={["view chat", panel && "with-panel", admin && "admin"].filter(Boolean).join(" ")} hidden={hidden}>
      <ChatList
        chats={chats}
        openId={temporary ? null : chat?.id}
        temporary={temporary}
        admin={admin}
        onConvert={convert}
        open={listOpen}
        onOpen={openChat}
        onNew={() => startNew(false)}
        onTemporary={() => startNew(!temporary)}
        onRename={rename}
        onArchive={archive}
        onDelete={remove}
      />

      <section className="chat-main">
        <header className="top chat-head">
          <button type="button" className="secondary list-toggle" aria-expanded={listOpen} onClick={() => setListOpen(!listOpen)}>
            Chats
          </button>
          <h1 className="chat-title" title={title}>
            {title}
          </h1>
          {admin && (
            <span className="admin-badge">
              <ShieldIcon size={13} />
              Admin
            </span>
          )}
          {chat?.archived && <span className="badge unknown">Archived</span>}
          <span className="spacer" />
          <Memory context={context} />
          <button
            type="button"
            className={model === "down" ? "pill fail" : model === "ready" ? "pill ok" : "pill idle"}
            onClick={loadModel}
            title="The model runs on this computer and stays loaded. Click to check it again."
          >
            {MODEL_TEXT[model]}
          </button>
          <button
            type="button"
            className={admin ? "admin-toggle on" : "admin-toggle"}
            aria-pressed={admin}
            onClick={() => switchMode(!admin)}
            title={
              admin
                ? "Go back to the normal chats, which only read the data"
                : "Open admin mode: a separate list of chats that can change the data, each change with two confirmations"
            }
          >
            <ShieldIcon size={15} />
            {admin ? "Exit admin mode" : "Admin mode"}
          </button>
          <Menu label="Chat options" items={menuItems} />
        </header>
        {admin && <AdminBar onSay={send} onExample={fillBox} />}

        <div
          className="chat-scroll"
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
        >
          {temporary && (
            <p className="review temp-note">
              Temporary chat. Nothing here is saved, and it is gone when you leave it or reload the page.
              {forgotten > 0 && ` It has grown long: the model no longer sees the first ${forgotten} message${forgotten === 1 ? "" : "s"}.`}
            </p>
          )}
          {!hasMessages && !chat?.summary && admin && <AdminEmpty onExample={fillBox} />}
          {!hasMessages && !chat?.summary && !admin && (
            <div className="chat-empty">
              <span className="empty-mark">
                <Icon name="sparkle" size={22} />
              </span>
              <h2>Ask anything</h2>
              <p className="muted">
                Ask about students and alumni in your own words, such as “how many alumni of the School of Law graduated in 2025” or
                “top 5 by CGPA in MBA”. The app searches the database (it only reads, never changes it) and spelling mistakes are fine.
                Anything else is answered by LFM3-1.7B, which runs on this computer.{" "}
                {temporary ? "This chat will not be saved." : "This chat is saved in the list as soon as you send a message."}
              </p>
            </div>
          )}
          {chat?.summary && chat.summary_upto === 0 && <Fold summary={chat.summary} continued />}
          {messages.map((m, i) => (
            <Fragment key={m.key}>
              {m.role === "user" ? (
                <div className="msg user">
                  {m.files?.length > 0 && (
                    <div className="sent-files">
                      {m.files.map((f, j) =>
                        f.preview ? (
                          <img key={j} src={f.preview} alt={f.name} title={f.name} />
                        ) : (
                          <span className="sent-file" key={j}>
                            <Icon name={f.kind === "image" ? "image" : "file"} size={14} />
                            {f.name}
                          </span>
                        )
                      )}
                    </div>
                  )}
                  {m.content}
                </div>
              ) : (
                <Answer msg={m} waiting={waiting} onPick={send} canPick={!busy && i === messages.length - 1} />
              )}
              {/* a change this answer prepared: what it would alter, and the two confirmations */}
              {m.role !== "user" && m.request && <RequestCard item={m.request} onChange={(updated) => setRequest(m.key, updated)} onSay={send} busyElsewhere={Boolean(busy)} />}
              {/* the database result sits under the answer to its question (or under the question, if no answer followed) */}
              {m.role === "user" && m.lookup && messages[i + 1]?.role !== "assistant" && <Lookup lookup={m.lookup} onPick={send} busy={Boolean(busy)} onOpen={() => setPanel({ key: m.key, question: m.content, lookup: m.lookup })} />}
              {m.role !== "user" && messages[i - 1]?.lookup && (
                <Lookup lookup={messages[i - 1].lookup} onPick={send} busy={Boolean(busy)} onOpen={() => setPanel({ key: messages[i - 1].key, question: messages[i - 1].content, lookup: messages[i - 1].lookup })} />
              )}
              {chat?.summary && chat.summary_upto > 0 && m.id === chat.summary_upto && <Fold summary={chat.summary} />}
            </Fragment>
          ))}
        </div>

        {busy === "compress" && <p className="muted waiting status-line">Compressing the older messages. This takes about half a minute…</p>}
        {busy === "continue" && <p className="muted waiting status-line">Writing a summary to start the new chat from. This takes about half a minute…</p>}
        {problem && <p className="error status-line">{problem}</p>}

        {voice.problem && <p className="error status-line">{voice.problem}</p>}
        <div
          className={dragging ? "composer dragging" : "composer"}
          onDragOver={(e) => {
            if (![...e.dataTransfer.types].includes("Files")) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            addFiles(e.dataTransfer.files);
          }}
        >
          {attached.length > 0 && (
            <div className="attached">
              {attached.map((a, i) => (
                <span className="attachment" key={i}>
                  {a.kind === "image" ? <img src={a.preview} alt="" /> : <Icon name="file" size={16} />}
                  <span className="attachment-text">
                    <span className="attachment-name">{a.name}</span>
                    <span className="muted">
                      {a.kind === "image"
                        ? a.note || "picture"
                        : [a.usns ? `${a.usns.toLocaleString()} USN${a.usns === 1 ? "" : "s"}` : `${a.text.length.toLocaleString()} characters`, a.listOnly && "only the USNs fit", !a.listOnly && a.cut && "beginning only", a.note]
                            .filter(Boolean)
                            .join(" · ")}
                    </span>
                  </span>
                  <button type="button" className="attachment-remove" aria-label={`Remove ${a.name}`} title="Remove" onClick={() => setAttached(attached.filter((_, j) => j !== i))}>
                    <Icon name="close" size={13} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="composer-row">
            <input
              ref={picker}
              type="file"
              hidden
              multiple
              accept={ACCEPT}
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <button type="button" className="composer-tool" aria-label="Attach files" title="Attach a picture, a text or CSV file, or an Excel sheet (or drop it here)" onClick={() => picker.current.click()}>
              <Icon name="paperclip" size={19} />
            </button>
            <textarea
              ref={box}
              rows={1}
              value={input}
              placeholder={dragging ? "Drop the file here" : voice.state === "listening" ? "Listening…" : admin ? "Describe a change (with the USN), or ask about students…" : "Ask about students and alumni, or anything else…"}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              onPaste={(e) => {
                if (!e.clipboardData.files.length) return;
                e.preventDefault(); // a pasted screenshot becomes an attachment
                addFiles(e.clipboardData.files);
              }}
            />
            {voiceSupported && (
              <button
                type="button"
                className={voice.state === "listening" ? "composer-tool listening" : "composer-tool"}
                aria-label={voice.state === "idle" ? "Speak instead of typing" : "Stop listening"}
                aria-pressed={voice.state !== "idle"}
                title={
                  voice.state === "listening"
                    ? `Listening (${voice.where === "device" ? "recognised on this computer" : "recognised online by the browser"}). Click to stop.`
                    : "Speak instead of typing"
                }
                disabled={voice.state === "starting"}
                onClick={toggleVoice}
              >
                <Icon name="mic" size={19} />
              </button>
            )}
            {busy ? (
              <button type="button" className="send stop" aria-label="Stop" title={busy === "reply" ? "Stop the answer (Esc)" : "Stop (Esc)"} onClick={() => abort.current?.abort()}>
                <span className="stop-square" aria-hidden="true" />
              </button>
            ) : (
              <button type="button" className="send" aria-label="Send" title="Send (Enter)" disabled={(!input.trim() && !attached.length) || Boolean(busy)} onClick={send}>
                <Icon name="arrowUp" size={18} strokeWidth={2.2} />
              </button>
            )}
          </div>
        </div>
      </section>

      {panel && <ResultPanel key={panel.key} item={panel} onClose={() => setPanel(null)} />}
    </main>
  );
}
