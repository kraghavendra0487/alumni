import { useEffect, useMemo, useState } from "react";
import { fetchCached, getCached } from "../api.js";
import { FILTER_KEYS, queryToParams } from "../labels.js";
import { createLogger } from "../logger.js";

const log = createLogger("export");

// The export window: choose which students (the filtered list or everyone) and which
// columns, see the first rows of the result, then download it as a file that opens in Excel.
export default function ExportDialog({ query, filteredTotal, onClose }) {
  const filtersOn = FILTER_KEYS.filter((k) => query[k]).length;
  const [scope, setScope] = useState(filtersOn ? "filtered" : "all");
  const [options, setOptions] = useState(() => getCached("/api/export/options") || null);
  const [picked, setPicked] = useState(null); // column keys, set once the options arrive
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    fetchCached("/api/export/options")
      .then((d) => live && setOptions(d))
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, []);

  const allColumns = useMemo(() => (options ? options.groups.flatMap((g) => g.columns) : []), [options]);
  useEffect(() => {
    if (options && picked === null) setPicked(allColumns.filter((c) => c.on).map((c) => c.key));
  }, [options, picked, allColumns]);

  // The same address is used for the preview and the download, so they always agree.
  const address = (kind) => {
    const params = queryToParams(query); // the filters and sort order of the list
    params.delete("page");
    params.delete("limit");
    params.set("scope", scope);
    params.set("columns", allColumns.filter((c) => picked?.includes(c.key)).map((c) => c.key).join(","));
    return `/api/export/${kind}?${params}`;
  };
  const ready = options && picked && picked.length > 0;
  const previewUrl = ready ? address("preview") : null;

  useEffect(() => {
    if (!previewUrl) return;
    const hit = getCached(previewUrl);
    if (hit) return setPreview(hit);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchCached(previewUrl, { signal: controller.signal })
        .then((d) => {
          setPreview(d);
          setError("");
        })
        .catch((e) => e.name !== "AbortError" && setError(e.message));
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [previewUrl]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const toggle = (key) => setPicked((now) => (now.includes(key) ? now.filter((k) => k !== key) : [...now, key]));
  const setGroup = (group, on) => {
    const keys = group.columns.map((c) => c.key);
    setPicked((now) => (on ? [...new Set([...now, ...keys])] : now.filter((k) => !keys.includes(k))));
  };

  const download = () => {
    const link = document.createElement("a");
    link.href = address("download");
    link.download = "";
    document.body.append(link);
    link.click();
    link.remove();
    log.info("export downloaded", { scope, columns: picked.length, rows: preview?.total });
  };

  const everyone = options?.students;
  const rowCount = scope === "all" ? everyone : filteredTotal ?? preview?.total;
  const showing = preview && preview.scope === scope ? preview : null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Export" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <h2>Export</h2>
          <button type="button" className="secondary" onClick={onClose}>
            Close <span className="muted">Esc</span>
          </button>
        </header>

        <div className="modal-body">
          <h3>1 · Which students</h3>
          <div className="ex-scopes" role="radiogroup" aria-label="Which students">
            <button
              type="button"
              role="radio"
              aria-checked={scope === "filtered"}
              className="ex-scope"
              disabled={!filtersOn}
              onClick={() => setScope("filtered")}
            >
              <span className="ex-scope-title">Filtered list</span>
              <span className="ex-scope-count">{filtersOn ? `${(filteredTotal ?? 0).toLocaleString()} students` : "No filters are on"}</span>
              <span className="muted">
                {filtersOn
                  ? `Only the students matching the ${filtersOn === 1 ? "filter" : `${filtersOn} filters`} you have on, in the order shown.`
                  : "Turn on a filter or type a search first."}
              </span>
            </button>
            <button type="button" role="radio" aria-checked={scope === "all"} className="ex-scope" onClick={() => setScope("all")}>
              <span className="ex-scope-title">Master data</span>
              <span className="ex-scope-count">{everyone ? `${everyone.toLocaleString()} students` : "Everyone"}</span>
              <span className="muted">Every student in the database. Filters and search are ignored.</span>
            </button>
          </div>

          <div className="ex-columns-head">
            <h3>2 · Which columns {picked && <span className="muted">· {picked.length} of {allColumns.length}</span>}</h3>
            {options && (
              <div className="ex-presets">
                <button type="button" className="link" onClick={() => setPicked(allColumns.filter((c) => c.on).map((c) => c.key))}>
                  Standard
                </button>
                <button type="button" className="link" onClick={() => setPicked(allColumns.map((c) => c.key))}>
                  Everything
                </button>
                <button type="button" className="link" onClick={() => setPicked([])}>
                  None
                </button>
              </div>
            )}
          </div>
          {!options && !error && <p className="muted">Loading...</p>}
          {options && picked && (
            <div className="ex-groups">
              {options.groups.map((group) => {
                const on = group.columns.filter((c) => picked.includes(c.key)).length;
                return (
                  <div className="ex-group" key={group.name}>
                    <label className="ex-group-name">
                      <input
                        type="checkbox"
                        checked={on === group.columns.length}
                        ref={(el) => el && (el.indeterminate = on > 0 && on < group.columns.length)}
                        onChange={(e) => setGroup(group, e.target.checked)}
                      />
                      {group.name}
                      <span className="muted">
                        {on}/{group.columns.length}
                      </span>
                    </label>
                    <div className="seg">
                      {group.columns.map((c) => (
                        <button type="button" key={c.key} className="toggle" aria-pressed={picked.includes(c.key)} onClick={() => toggle(c.key)}>
                          {c.label}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <h3>
            3 · Preview{" "}
            {showing && (
              <span className="muted">
                · first {showing.rows.length} of {showing.total.toLocaleString()} rows · {showing.columns.length} columns
              </span>
            )}
          </h3>
          {error && <p className="error">Could not prepare the export: {error}</p>}
          {picked && picked.length === 0 && <p className="muted">Tick at least one column.</p>}
          {ready && !showing && !error && <p className="muted">Preparing the preview...</p>}
          {ready && showing && (
            <div className="ex-preview">
              <table>
                <thead>
                  <tr>
                    {showing.columns.map((c) => (
                      <th key={c.key}>{c.label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {showing.rows.map((row, i) => (
                    <tr key={i}>
                      {row.map((cell, j) => (
                        <td key={j}>{cell === null || cell === "" ? <span className="muted">—</span> : String(cell)}</td>
                      ))}
                    </tr>
                  ))}
                  {showing.rows.length === 0 && (
                    <tr>
                      <td colSpan={showing.columns.length} className="muted">
                        No students match.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <footer className="modal-foot">
          <span className="muted">The file holds personal data. Keep it somewhere safe and share it only with people allowed to see it.</span>
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ex-download" disabled={!ready || !rowCount} onClick={download}>
            Download CSV{rowCount ? ` · ${rowCount.toLocaleString()} rows` : ""}
          </button>
        </footer>
      </div>
    </div>
  );
}
