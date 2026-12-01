import { useState } from "react";

const Arrow = ({ d }) => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

// Page numbers to show: the first, the last, and a few around the current one.
// A gap is returned as null and drawn as "…".
export function pageNumbers(page, pages) {
  const wanted = new Set([1, pages]);
  for (let p = page - 1; p <= page + 1; p++) if (p >= 1 && p <= pages) wanted.add(p);
  if (page <= 3) for (let p = 1; p <= Math.min(4, pages); p++) wanted.add(p);
  if (page >= pages - 2) for (let p = Math.max(1, pages - 3); p <= pages; p++) wanted.add(p);
  const sorted = [...wanted].sort((a, b) => a - b);
  const out = [];
  for (const p of sorted) {
    const before = out[out.length - 1];
    if (before && p - before === 2) out.push(before + 1); // a gap of one page: show the page, not "…"
    else if (before && p - before > 2) out.push(null);
    out.push(p);
  }
  return out;
}

// The bar under the list: what is shown, page buttons, jump to a page, rows per page.
export default function Pager({ page, pages, total, from, to, limit, matching, onPage, onLimit }) {
  const [jump, setJump] = useState("");
  const go = (e) => {
    e.preventDefault();
    const wanted = parseInt(jump, 10);
    if (Number.isInteger(wanted)) onPage(Math.min(Math.max(wanted, 1), pages));
    setJump("");
  };

  return (
    <nav className="pg" aria-label="Pages">
      <span className="pg-info">
        {total ? (
          <>
            <strong>
              {from.toLocaleString()}–{to.toLocaleString()}
            </strong>{" "}
            of <strong>{total.toLocaleString()}</strong> {matching ? "matching" : "students"}
          </>
        ) : (
          "No matches"
        )}
      </span>

      {pages > 1 && (
        <div className="pg-pages">
          <button type="button" className="pg-btn" disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label="Previous page" title="Previous page">
            <Arrow d="M15 6l-6 6 6 6" />
          </button>
          {pageNumbers(page, pages).map((p, i) =>
            p === null ? (
              <span key={`gap-${i}`} className="pg-gap" aria-hidden="true">
                …
              </span>
            ) : (
              <button
                type="button"
                key={p}
                className="pg-btn"
                aria-current={p === page ? "page" : undefined}
                aria-label={`Page ${p}`}
                onClick={() => onPage(p)}
              >
                {p.toLocaleString()}
              </button>
            )
          )}
          <button type="button" className="pg-btn" disabled={page >= pages} onClick={() => onPage(page + 1)} aria-label="Next page" title="Next page">
            <Arrow d="M9 6l6 6-6 6" />
          </button>
        </div>
      )}

      <div className="pg-tools">
        {pages > 7 && (
          <form className="pg-jump" onSubmit={go}>
            <label>
              Go to page
              <input type="number" min="1" max={pages} value={jump} onChange={(e) => setJump(e.target.value)} placeholder={String(page)} />
            </label>
          </form>
        )}
        <label className="pg-size">
          Rows per page
          <select value={limit} onChange={(e) => onLimit(Number(e.target.value))}>
            <option value={25}>25</option>
            <option value={50}>50</option>
            <option value={100}>100</option>
          </select>
        </label>
      </div>
    </nav>
  );
}
