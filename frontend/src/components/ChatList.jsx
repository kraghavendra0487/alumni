import { useEffect, useRef, useState } from "react";
import Icon from "./Icon.jsx";

// A "⋯" button that opens a short list of actions.
export function Menu({ label, items }) {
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
      <button type="button" className="mini menu-button" aria-haspopup="menu" aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen(!open)}>
        ⋯
      </button>
      {open && (
        <div className="menu-list" role="menu">
          {items.filter(Boolean).map((item) => (
            <button
              type="button"
              role="menuitem"
              key={item.label}
              className={item.danger ? "menu-item danger" : "menu-item"}
              disabled={item.disabled}
              onClick={() => {
                setOpen(false);
                item.run();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

function ago(iso) {
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  if (seconds < 172800) return "yesterday";
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function RenameBox({ title, onDone }) {
  const [value, setValue] = useState(title);
  const finished = useRef(false);
  const finish = (save) => {
    if (finished.current) return;
    finished.current = true;
    const next = value.replace(/\s+/g, " ").trim();
    onDone(save && next && next !== title ? next : null);
  };
  return (
    <input
      className="rename"
      autoFocus
      aria-label="Chat name"
      maxLength={80}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.target.select()}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(true);
        if (e.key === "Escape") finish(false);
      }}
    />
  );
}

// The saved chats, newest first, with the archived ones folded away underneath.
// In admin mode the list holds the admin chats only (the page asks the backend for those), there
// is no temporary chat, and nothing can be converted: an admin chat stays an admin chat.
export default function ChatList({ chats, openId, temporary, admin = false, open, onOpen, onNew, onTemporary, onRename, onArchive, onDelete, onConvert }) {
  const [renamingId, setRenamingId] = useState(null);
  const current = (chats || []).filter((c) => !c.archived);
  const archived = (chats || []).filter((c) => c.archived);

  const row = (c) => (
    <div className={c.id === openId ? "chat-item on" : "chat-item"} key={c.id}>
      {renamingId === c.id ? (
        <RenameBox
          title={c.title}
          onDone={(title) => {
            setRenamingId(null);
            if (title) onRename(c.id, title);
          }}
        />
      ) : (
        <button type="button" className="chat-open" onClick={() => onOpen(c.id)} title={c.title}>
          <span className="chat-item-title">{c.title}</span>
          <span className="muted">{ago(c.updated_at)}</span>
        </button>
      )}
      <Menu
        label="Chat options"
        items={[
          { label: "Rename", run: () => setRenamingId(c.id) },
          !admin && onConvert && { label: "Convert to admin chat", run: () => onConvert(c) },
          { label: c.archived ? "Unarchive" : "Archive", run: () => onArchive(c.id, !c.archived) },
          { label: "Delete", danger: true, run: () => onDelete(c) },
        ]}
      />
    </div>
  );

  return (
    <aside className={open ? "chat-list open" : "chat-list"}>
      <div className="chat-list-top">
        <button type="button" className="new-chat" onClick={onNew}>
          <Icon name="plus" size={16} strokeWidth={2.2} />
          {admin ? "New admin chat" : "New chat"}
        </button>
        {!admin && (
          <button
            type="button"
            className={temporary ? "secondary picked" : "secondary"}
            aria-pressed={temporary}
            onClick={onTemporary}
            title="A chat that is not saved and disappears when you leave it"
          >
            Temporary
          </button>
        )}
      </div>
      {admin && <p className="chat-list-note">Admin chats. Kept apart from the normal chats.</p>}
      <div className="chat-list-scroll">
        {chats === null && <p className="muted">Loading…</p>}
        {chats && current.length === 0 && (
          <p className="muted">
            {archived.length
              ? "No current chats."
              : admin
                ? "No admin chats yet. Start one here, or convert a normal chat from its ⋯ menu."
                : "No saved chats yet. Your chats will appear here."}
          </p>
        )}
        {current.map(row)}
        {archived.length > 0 && (
          <details className="archived">
            <summary>Archived ({archived.length})</summary>
            {archived.map(row)}
          </details>
        )}
      </div>
    </aside>
  );
}
