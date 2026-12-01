import { useEffect, useRef, useState } from "react";
import {
  FILTER_KEYS, LINKEDIN_LABEL, MULTI_KEYS, SOURCE_LABEL, STATUS_KEYS, STATUS_LABEL, listOf, statusList, toggleIn, toggleStatus,
} from "../labels.js";
import { isDefaultSettings, sameSettings } from "../savedSettings.js";
import Icon from "./Icon.jsx";

const n = (value) => Number(value).toLocaleString();
const same = (a, b) => String(a ?? "") === String(b ?? "");

// A tick box drawn to match the rest of the bar.
function Box({ on }) {
  return (
    <span className={on ? "box on" : "box"} aria-hidden="true">
      {on && <Icon name="check" size={13} strokeWidth={3} />}
    </span>
  );
}

// ---------------------------------------------------------------- building blocks

// Open/closed state for a pop-up that closes on a click elsewhere or on Esc.
function usePopover(startOpen = false) {
  const [open, setOpen] = useState(startOpen);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      ref.current?.querySelector("button")?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return { open, setOpen, ref };
}

// A pill-shaped button that opens a list of tick boxes: any number can be chosen.
// "value" is the chosen values as one comma-separated string ("" = any).
export function Dropdown({ icon, anyLabel, prefix = "", value, options, onChange, defaultOpen = false }) {
  const { open, setOpen, ref } = usePopover(defaultOpen);
  const [alignRight, setAlignRight] = useState(false);
  const [find, setFind] = useState("");
  const menuRef = useRef(null);
  const picked = listOf(value);
  const chosen = options.filter((o) => picked.includes(String(o.value)));
  const searchable = options.length > 8;
  const shown = find.trim()
    ? options.filter((o) => `${o.label} ${o.hint || ""}`.toLowerCase().includes(find.trim().toLowerCase()))
    : options;

  // What the pill says: the choices themselves if they fit, otherwise the first and a count.
  const names = chosen.map((o) => o.label);
  const joined = names.join(", ");
  const pillText = !names.length ? anyLabel : prefix + (joined.length <= 24 ? joined : `${names[0]} +${names.length - 1}`);

  const toggleOpen = () => {
    // keep the list on screen when the button is near the right edge
    if (!open && ref.current) setAlignRight(ref.current.getBoundingClientRect().left + 440 > window.innerWidth - 16);
    if (open) setFind("");
    setOpen(!open);
  };
  useEffect(() => {
    if (!open) return;
    (menuRef.current?.querySelector("input") || menuRef.current?.querySelector(".dd-list button"))?.focus();
  }, [open]);

  const close = () => {
    setOpen(false);
    setFind("");
    ref.current?.querySelector("button")?.focus();
  };
  const onKeyDown = (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...menuRef.current.querySelectorAll(".dd-list button")];
    const at = items.indexOf(document.activeElement);
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };

  return (
    <div className="dd" ref={ref}>
      <button type="button" className={picked.length ? "pill-btn on" : "pill-btn"} aria-haspopup="listbox" aria-expanded={open} onClick={toggleOpen}>
        <Icon name={icon} />
        <span className="pill-text">{pillText}</span>
        <Icon name="chevron" size={16} className="chev" />
      </button>
      {open && (
        <div className={alignRight ? "dd-menu right" : "dd-menu"} ref={menuRef} onKeyDown={onKeyDown}>
          {searchable && (
            <input className="dd-find" type="search" aria-label="Find in this list" placeholder="Type to find..." value={find} onChange={(e) => setFind(e.target.value)} />
          )}
          <div className="dd-list" role="listbox" aria-multiselectable="true">
            {!find.trim() && (
              <button type="button" role="option" aria-selected={!picked.length} className="dd-item" onClick={() => onChange("")}>
                <Box on={!picked.length} />
                <span className="dd-text">{anyLabel}</span>
              </button>
            )}
            {shown.map((o) => {
              const on = picked.includes(String(o.value));
              return (
                <button
                  type="button"
                  role="option"
                  key={o.value}
                  aria-selected={on}
                  className={o.count === 0 && !on ? "dd-item zero" : "dd-item"}
                  onClick={() => onChange(toggleIn(value, o.value))}
                >
                  <Box on={on} />
                  <span className="dd-text">
                    {o.label}
                    {o.hint && <small className="dd-hint">{o.hint}</small>}
                  </span>
                  {o.count !== undefined && <span className="dd-count">{n(o.count)}</span>}
                </button>
              );
            })}
            {shown.length === 0 && <span className="dd-empty">Nothing matches.</span>}
          </div>
          <div className="dd-foot">
            <span className="muted">{picked.length ? `${picked.length} selected` : "Tick one or more"}</span>
            <button type="button" className="link" disabled={!picked.length} onClick={() => onChange("")}>
              Clear
            </button>
            <button type="button" className="dd-done" onClick={close}>
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// A row of on/off buttons, for filters with only a few options. Any number can be on.
function Toggles({ label, value, options, onChange }) {
  const picked = listOf(value);
  return (
    <div className="fb-group">
      <span className="fb-label">{label}</span>
      <div className="seg" role="group" aria-label={label}>
        {options.map((o) => {
          const on = picked.includes(String(o.value));
          return (
            <button
              type="button"
              key={o.value}
              className={o.count === 0 && !on ? "toggle zero" : "toggle"}
              aria-pressed={on}
              onClick={() => onChange(toggleIn(value, o.value))}
            >
              {on && <Icon name="check" size={14} strokeWidth={2.6} />}
              {o.label}
              {o.count !== undefined && <span className="toggle-n">{n(o.count)}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the filter bar

const ADVANCED = ["level", "admission_year", "gender", "linkedin", "employer", "missing", "review", "early_exit", "source", "alumni_email"];
const LEVEL_ORDER = ["UG", "PG", "Executive", "PhD"];
const LINKEDIN_CHOICES = ["has", "none", "verified", "unverified", "review", "not_found", "not_searched"];

export default function Filters({ query, qInput, setQInput, setFilter, clearAll, facets, searchRef, saved, onSave, onForget, onUseSaved, onExport }) {
  const advancedActive = ADVANCED.filter((k) => query[k]).length;
  const [showMore, setShowMore] = useState(advancedActive > 0);
  const f = facets || {};

  const ticked = statusList(query.status);
  const statusCount = Object.fromEntries((f.statuses || []).map((s) => [s.value, s.n]));
  const linkedinCount = Object.fromEntries((f.linkedin || []).map((r) => [r.value, r.n]));
  const employerCount = Object.fromEntries((f.employer || []).map((r) => [r.value, r.n]));
  const missingCount = Object.fromEntries((f.missing || []).map((r) => [r.value, r.n]));
  const alumniEmailCount = Object.fromEntries((f.alumniEmail || []).map((r) => [r.value, r.n]));
  const sourceCount = Object.fromEntries((f.sources || []).map((r) => [r.value, r.n]));
  const sourceOptions = Object.entries(SOURCE_LABEL).map(([value, [label, hint]]) => ({ value, label, hint, count: sourceCount[value] }));
  const flagCount = f.flags || {};
  const matchesSaved = saved && sameSettings(query, saved);

  // Programs that belong to the chosen schools and levels (all programs if none are chosen).
  const programsFor = (schoolValue, levelValue) => {
    const schoolsOn = listOf(schoolValue);
    const levelsOn = listOf(levelValue);
    return (f.programs || []).filter(
      (p) => (!schoolsOn.length || schoolsOn.includes(p.school_code)) && (!levelsOn.length || levelsOn.includes(p.level))
    );
  };
  // Changing schools or levels drops any chosen program that no longer fits.
  const setScope = (field, value) => {
    const allowed = programsFor(field === "school" ? value : query.school, field === "level" ? value : query.level).map((p) => String(p.id));
    setFilter(field, value, { program_id: listOf(query.program_id).filter((id) => allowed.includes(id)).join(",") });
  };
  const change = (field, value) => (field === "school" || field === "level" ? setScope(field, value) : setFilter(field, value));

  const schools = (f.schools || []).map((s) => ({ value: s.code, label: s.code, hint: s.name, count: s.n }));
  const programs = programsFor(query.school, query.level).map((p) => ({ value: p.id, label: p.name, hint: p.level, count: p.n }));
  const years = (list) => (list || []).map((y) => ({ value: y.value, label: String(y.value), count: y.n }));
  const withCounts = (list) => (list || []).map((x) => ({ value: x.value, label: x.value, count: x.n }));
  const levels = withCounts(f.levels).sort((x, y) => LEVEL_ORDER.indexOf(x.value) - LEVEL_ORDER.indexOf(y.value));
  const linkedinOptions = LINKEDIN_CHOICES.map((v) => ({ value: v, label: LINKEDIN_LABEL[v], count: linkedinCount[v] }));

  // Removable reminders of the filters in use: one per chosen value (status is always visible, so it has none).
  const chipText = {
    q: (v) => `Search: ${v}`,
    school: (v) => v,
    level: (v) => v,
    program_id: (v) => (f.programs || []).find((p) => same(p.id, v))?.name || "Program",
    admission_year: (v) => `Joined ${v}`,
    graduation_year: (v) => `Graduated ${v}`,
    gender: (v) => v,
    linkedin: (v) => `LinkedIn: ${LINKEDIN_LABEL[v] || v}`,
    employer: (v) => (v === "known" ? "Employer known" : "Employer not known"),
    missing: (v) => `No ${v}`,
    review: () => "Needs review",
    early_exit: () => "Early exit",
    source: (v) => `Source: ${SOURCE_LABEL[v]?.[0] || v}`,
    alumni_email: (v) => (v === "has" ? "Has alumni email" : "No alumni email"),
  };
  const active = FILTER_KEYS.filter((k) => query[k]);
  const chips = active
    .filter((key) => key !== "status")
    .flatMap((key) => {
      if (MULTI_KEYS.includes(key)) {
        return listOf(query[key]).map((v) => ({ id: `${key}-${v}`, text: chipText[key](v), remove: () => change(key, toggleIn(query[key], v)) }));
      }
      return [{ id: key, text: chipText[key](query[key]), remove: () => (key === "q" ? setQInput("") : setFilter(key, "")) }];
    });

  return (
    <section className="filters">
      <div className="fb-bar">
        <label className="fb-search">
          <Icon name="search" />
          <input
            ref={searchRef}
            type="search"
            aria-label="Search"
            placeholder="Search name, USN, email, phone, company...  ( / )"
            value={qInput}
            onChange={(e) => setQInput(e.target.value)}
          />
        </label>

        <button
          type="button"
          className={advancedActive ? "pill-btn on" : "pill-btn"}
          aria-expanded={showMore}
          onClick={() => setShowMore(!showMore)}
        >
          <Icon name="filter" />
          Filters
          {advancedActive > 0 && <span className="count-dot">{advancedActive}</span>}
          <Icon name="chevron" size={16} className="chev" />
        </button>

        <Dropdown icon="school" anyLabel="All schools" value={query.school} options={schools} onChange={(v) => change("school", v)} />
        <Dropdown icon="program" anyLabel="All programs" value={query.program_id} options={programs} onChange={(v) => change("program_id", v)} />
        <Dropdown
          icon="calendar"
          anyLabel="Any graduation year"
          prefix="Graduated "
          value={query.graduation_year}
          options={years(f.graduationYears)}
          onChange={(v) => change("graduation_year", v)}
        />

        <span className="fb-divider" aria-hidden="true" />

        <div className="fb-save" title="Keeps the filters, sort order and rows per page in this browser. Search text is not saved.">
          {matchesSaved ? (
            <>
              <span className="pill-btn saved-pill">
                <Icon name="check" />
                Saved view
              </span>
              <button type="button" className="link" onClick={onForget}>
                Forget
              </button>
            </>
          ) : (
            <>
              {saved && (
                <button type="button" className="link" onClick={onUseSaved}>
                  Back to saved
                </button>
              )}
              <button type="button" className="pill-btn" disabled={!saved && isDefaultSettings(query)} onClick={onSave}>
                <Icon name="save" />
                Save view
              </button>
            </>
          )}
          {onExport && (
            <button type="button" className="pill-btn primary" onClick={onExport} title="Download the filtered list or the master data as a file">
              <Icon name="export" />
              Export
            </button>
          )}
        </div>
      </div>

      <div className="fb-row">
        <span className="fb-label">Status</span>
        <div className="seg" role="group" aria-label="Status">
          {STATUS_KEYS.map((s) => (
            <button
              type="button"
              key={s}
              className={statusCount[s] === 0 && !ticked.includes(s) ? "toggle zero" : "toggle"}
              aria-pressed={ticked.includes(s)}
              onClick={() => setFilter("status", toggleStatus(query.status, s))}
            >
              {ticked.includes(s) && <Icon name="check" size={14} strokeWidth={2.6} />}
              {STATUS_LABEL[s]}
              {statusCount[s] !== undefined && <span className="toggle-n">{n(statusCount[s])}</span>}
            </button>
          ))}
        </div>

        {chips.map((chip) => (
          <button type="button" key={chip.id} className="chip" onClick={chip.remove} title="Remove this filter">
            {chip.text} <span aria-hidden="true">×</span>
          </button>
        ))}
        {active.length > 0 && (
          <button type="button" className="link" onClick={clearAll}>
            Clear all
          </button>
        )}
      </div>

      {showMore && (
        <div className="fb-panel">
          <Toggles label="Level" value={query.level} options={levels} onChange={(v) => change("level", v)} />
          <Toggles label="Joined" value={query.admission_year} options={years(f.admissionYears)} onChange={(v) => change("admission_year", v)} />
          <Toggles label="Gender" value={query.gender} options={withCounts(f.genders)} onChange={(v) => change("gender", v)} />
          <Toggles
            label="Employer"
            value={query.employer}
            options={[
              { value: "known", label: "Known", count: employerCount.known },
              { value: "unknown", label: "Not known", count: employerCount.unknown },
            ]}
            onChange={(v) => change("employer", v)}
          />
          <Toggles
            label="Missing contact"
            value={query.missing}
            options={[
              { value: "phone", label: "No phone", count: missingCount.phone },
              { value: "email", label: "No email", count: missingCount.email },
            ]}
            onChange={(v) => change("missing", v)}
          />
          <Toggles
            label="Alumni email"
            value={query.alumni_email}
            options={[
              { value: "has", label: "With", count: alumniEmailCount.has },
              { value: "none", label: "Without", count: alumniEmailCount.none },
            ]}
            onChange={(v) => change("alumni_email", v)}
          />
          <div className="fb-group">
            <span className="fb-label">Flags</span>
            <div className="seg" role="group" aria-label="Flags">
              <button type="button" className="toggle" aria-pressed={query.review === "1"} onClick={() => setFilter("review", query.review === "1" ? "" : "1")}>
                {query.review === "1" && <Icon name="check" size={14} strokeWidth={2.6} />}
                Needs review
                {flagCount.review !== undefined && <span className="toggle-n">{n(flagCount.review)}</span>}
              </button>
              <button
                type="button"
                className="toggle"
                aria-pressed={query.early_exit === "1"}
                onClick={() => setFilter("early_exit", query.early_exit === "1" ? "" : "1")}
              >
                {query.early_exit === "1" && <Icon name="check" size={14} strokeWidth={2.6} />}
                Early exit
                {flagCount.early_exit !== undefined && <span className="toggle-n">{n(flagCount.early_exit)}</span>}
              </button>
            </div>
          </div>
          <div className="fb-group">
            <span className="fb-label">LinkedIn</span>
            <Dropdown icon="linkedin" anyLabel="Any LinkedIn status" value={query.linkedin} options={linkedinOptions} onChange={(v) => change("linkedin", v)} />
          </div>
          <div className="fb-group">
            <span className="fb-label">Source of data</span>
            <Dropdown icon="filter" anyLabel="Any source" prefix="From " value={query.source} options={sourceOptions} onChange={(v) => change("source", v)} />
          </div>
        </div>
      )}
    </section>
  );
}
