import { useCallback, useEffect, useRef, useState } from "react";
import { clearCache, fetchCached, fetchFresh, getCached, prefetch } from "./api.js";
import { DEFAULT_QUERY, FILTER_KEYS, facetsUrl, queryFromParams, queryToParams, studentsUrl } from "./labels.js";
import Filters from "./components/Filters.jsx";
import StudentTable from "./components/StudentTable.jsx";
import StudentPanel from "./components/StudentPanel.jsx";
import Pager from "./components/Pager.jsx";
import ExportDialog from "./components/ExportDialog.jsx";
import Chat from "./components/Chat.jsx";
import { DATA_CHANGED } from "./components/Admin.jsx";
import Sidebar from "./components/Sidebar.jsx";
import { createLogger } from "./logger.js";
import { forgetSettings, isDefaultSettings, loadSettings, saveSettings } from "./savedSettings.js";

const log = createLogger("ui");

// Loads a URL, showing a cached answer at once and cancelling requests that are no longer wanted.
// Changing "refresh" loads it again (used after the data itself was changed).
function useData(url, refresh = 0) {
  const [state, setState] = useState(() => ({ data: getCached(url) ?? null, loading: !getCached(url), error: "" }));
  useEffect(() => {
    const hit = getCached(url);
    if (hit) {
      setState({ data: hit, loading: false, error: "" });
      return;
    }
    const controller = new AbortController();
    setState((s) => ({ ...s, loading: true, error: "" })); // keep showing the previous rows meanwhile
    fetchCached(url, { signal: controller.signal })
      .then((data) => setState({ data, loading: false, error: "" }))
      .catch((e) => {
        if (e.name !== "AbortError") setState((s) => ({ ...s, loading: false, error: e.message }));
      });
    return () => controller.abort();
  }, [url, refresh]);
  return state;
}

function readUrl() {
  const params = new URLSearchParams(window.location.search);
  // A link or a refresh says exactly what to show. Opening the page plain uses the saved settings.
  const linked = Object.keys(DEFAULT_QUERY).some((key) => params.has(key));
  const saved = linked ? null : loadSettings();
  return {
    query: saved ? { ...DEFAULT_QUERY, ...saved } : queryFromParams(params),
    student: parseInt(params.get("student"), 10) || null,
  };
}

// The page frame: a side bar that switches between the two views. Both stay
// loaded, so filters and a chat in progress survive switching back and forth.
export default function App() {
  const [view, setView] = useState(() =>
    new URLSearchParams(window.location.search).get("view") === "chat" ? "chat" : "alumni"
  );
  useEffect(() => {
    log.info("view opened", { view });
  }, [view]);
  return (
    <div className="shell">
      <Sidebar view={view} onView={setView} />
      <AlumniData view={view} />
      <Chat hidden={view !== "chat"} />
    </div>
  );
}

function AlumniData({ view }) {
  const initial = useRef(readUrl()).current;
  const [query, setQuery] = useState(initial.query);
  const [qInput, setQInput] = useState(initial.query.q);
  const [selectedId, setSelectedId] = useState(initial.student);
  const [health, setHealth] = useState(null);
  const [saved, setSaved] = useState(loadSettings);
  const searchRef = useRef(null);

  // When the data itself changes, everything already loaded is dropped and fetched again.
  // A change written in an admin chat announces itself on the window (see DATA_CHANGED in
  // components/Admin.jsx), and the filters and the list load again.
  const [refresh, setRefresh] = useState(0);
  const dataChanged = useCallback(() => {
    clearCache();
    setRefresh((n) => n + 1);
  }, []);
  useEffect(() => {
    window.addEventListener(DATA_CHANGED, dataChanged);
    return () => window.removeEventListener(DATA_CHANGED, dataChanged);
  }, [dataChanged]);

  // the counts on the filter buttons follow the filters in use
  const facets = useData(facetsUrl(query), refresh).data;
  const { data, loading, error } = useData(studentsUrl(query), refresh);

  // Typing in the search box updates the list after a short pause.
  useEffect(() => {
    if (qInput === query.q) return;
    const t = setTimeout(() => setQuery((q) => ({ ...q, q: qInput.trim(), page: 1 })), 200);
    return () => clearTimeout(t);
  }, [qInput, query.q]);

  // Keep the address bar in step, so a refresh or a shared link shows the same view.
  useEffect(() => {
    const params = queryToParams(query);
    if (view === "chat") params.set("view", "chat");
    if (selectedId) params.set("student", selectedId);
    const search = params.toString();
    window.history.replaceState(null, "", search ? `?${search}` : window.location.pathname);
  }, [query, selectedId, view]);

  // What the person is looking at, without any search text or names.
  useEffect(() => {
    if (selectedId) log.info("student opened", { id: selectedId });
  }, [selectedId]);
  useEffect(() => {
    const active = FILTER_KEYS.filter((k) => query[k]);
    log.debug("list changed", { filters: active.join(",") || "none", sort: `${query.sort} ${query.dir}`, page: query.page, rows: query.limit });
  }, [query]);
  useEffect(() => {
    if (error) log.warn("student list could not be loaded", { reason: error });
  }, [error]);

  // Load the next page in the background so "Next" is instant.
  const pages = data ? Math.max(1, Math.ceil(data.total / query.limit)) : 1;
  useEffect(() => {
    if (data && query.page < pages) prefetch(studentsUrl({ ...query, page: query.page + 1 }));
  }, [data, query, pages]);

  // "/" jumps to the search box.
  useEffect(() => {
    const onKey = (e) => {
      const typing = ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName);
      if (e.key === "/" && !typing && view === "alumni") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [view]);

  const testHealth = useCallback(async () => {
    const start = performance.now();
    try {
      const d = await fetchFresh("/api/health");
      setHealth({ ok: true, students: d.database.students, ms: Math.round(performance.now() - start) });
    } catch (e) {
      setHealth({ ok: false });
      log.error("health check failed: the backend is not reachable", { reason: e.message });
    }
  }, []);
  useEffect(() => {
    testHealth();
  }, [testHealth, refresh]); // again after the data changed: the student count is part of it

  // Changes one filter. "more" carries related changes made in the same step
  // (the filter bar uses it to drop programs that no longer fit the chosen schools).
  const setFilter = useCallback((field, value, more) => {
    setQuery((q) => ({ ...q, [field]: value, ...more, page: 1 }));
  }, []);

  // What is typed in the search box is never touched by choosing a filter: it stays
  // and is applied together with the filter. Only "Clear all" empties it.
  const typed = () => qInput.trim();

  const clearAll = () => {
    setQInput("");
    setQuery({ ...DEFAULT_QUERY, limit: query.limit });
  };

  // Saved settings: the filters, sort order and rows per page to open the page with.
  const saveCurrent = () => {
    if (isDefaultSettings(query)) {
      forgetSettings(); // saving "no filters" is the same as having nothing saved
      setSaved(null);
    } else {
      setSaved(saveSettings(query));
    }
    log.info("list settings saved");
  };
  const forgetSaved = () => {
    forgetSettings();
    setSaved(null);
  };
  const applySaved = () => {
    setQuery({ ...DEFAULT_QUERY, ...saved, q: typed() }); // a saved view holds no search text, so the typed one stays
  };

  const onSort = (sort) =>
    setQuery((q) => ({ ...q, sort, dir: q.sort === sort && q.dir === "asc" ? "desc" : "asc", page: 1 }));
  const goTo = (page) => setQuery((q) => ({ ...q, page: Math.min(Math.max(page, 1), pages) }));
  const closePanel = useCallback(() => setSelectedId(null), []);
  const [exporting, setExporting] = useState(false);
  const closeExport = useCallback(() => setExporting(false), []);
  const listTop = useRef(null);
  // Changing page from the bar under the list brings the top of the list back into view.
  const changePage = (page) => {
    goTo(page);
    listTop.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const filtersOn = FILTER_KEYS.some((k) => query[k]);
  const from = data && data.total ? (query.page - 1) * query.limit + 1 : 0;
  const to = data ? Math.min(query.page * query.limit, data.total) : 0;

  return (
    <main className="view container" hidden={view !== "alumni"}>
      <header className="top">
        <h1>Alumni data</h1>
        <button type="button" className={health?.ok === false ? "pill fail" : "pill ok"} onClick={testHealth} title="Test the connection again">
          {!health && "Checking..."}
          {health?.ok && `Connected · ${health.students.toLocaleString()} students · ${health.ms} ms`}
          {health?.ok === false && "Backend not reachable · retry"}
        </button>
      </header>

      <Filters
        query={query}
        qInput={qInput}
        setQInput={setQInput}
        setFilter={setFilter}
        clearAll={clearAll}
        facets={facets}
        searchRef={searchRef}
        saved={saved}
        onSave={saveCurrent}
        onForget={forgetSaved}
        onUseSaved={applySaved}
        onExport={() => setExporting(true)}
      />

      {error && <p className="error">Could not load students: {error}</p>}

      <div className="list-head" ref={listTop}>
        <span className="count">
          {data
            ? data.total
              ? `Showing ${from.toLocaleString()}–${to.toLocaleString()} of ${data.total.toLocaleString()}${filtersOn ? " matching" : ""}`
              : "No matches"
            : "Loading..."}
        </span>
      </div>

      <div className={loading ? "progress on" : "progress"} />
      <StudentTable data={data} loading={loading} query={query} onSort={onSort} onOpen={setSelectedId} />

      {data && (
        <Pager
          page={query.page}
          pages={pages}
          total={data.total}
          from={from}
          to={to}
          limit={query.limit}
          matching={filtersOn}
          onPage={changePage}
          onLimit={(limit) => setQuery((q) => ({ ...q, limit, page: 1 }))}
        />
      )}

      {selectedId && <StudentPanel key={refresh} id={selectedId} onClose={closePanel} />}
      {exporting && <ExportDialog query={query} filteredTotal={data?.total} onClose={closeExport} />}
    </main>
  );
}
