import { useRef } from "react";
import { prefetch } from "../api.js";
import { LINKEDIN_LABEL, STATUS_LABEL } from "../labels.js";
import Avatar from "./Avatar.jsx";

const COLUMNS = [
  { key: "name", label: "Name", sort: "name" },
  { key: "usn", label: "USN", sort: "usn" },
  { key: "program", label: "Program" },
  { key: "joined", label: "Joined", sort: "joined" },
  { key: "status", label: "Status", sort: "graduated" },
  { key: "email", label: "Email" },
  { key: "phone", label: "Phone" },
  { key: "linkedin", label: "LinkedIn" },
];

// An email address that, when it has to wrap, breaks before the "@" instead of mid-word.
function Email({ value }) {
  const at = value.lastIndexOf("@");
  if (at < 1) return value;
  return (
    <>
      {value.slice(0, at)}
      <wbr />
      {value.slice(at)}
    </>
  );
}

export default function StudentTable({ data, loading, query, onSort, onOpen }) {
  const hoverTimer = useRef(null);

  // Start loading a student's details when the pointer rests on their row.
  const warm = (id) => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => prefetch(`/api/students/${id}`), 80);
  };

  const rows = data?.rows;

  return (
    <div className={loading && rows ? "table-wrap loading" : "table-wrap"}>
      <table>
        <thead>
          <tr>
            {COLUMNS.map((col) => {
              const sorted = col.sort && query.sort === col.sort;
              return (
                <th key={col.key} aria-sort={sorted ? (query.dir === "desc" ? "descending" : "ascending") : undefined}>
                  {col.sort ? (
                    <button type="button" className="sort" onClick={() => onSort(col.sort)}>
                      {col.label}
                      <span className="arrow">{sorted ? (query.dir === "desc" ? "▼" : "▲") : ""}</span>
                    </button>
                  ) : (
                    col.label
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {!rows &&
            Array.from({ length: 10 }, (_, i) => (
              <tr key={i} className="skeleton">
                {COLUMNS.map((col) => (
                  <td key={col.key}>
                    <span />
                  </td>
                ))}
              </tr>
            ))}

          {rows?.map((s) => (
            <tr
              key={s.id}
              tabIndex={0}
              onClick={() => onOpen(s.id)}
              onKeyDown={(e) => e.key === "Enter" && onOpen(s.id)}
              onMouseEnter={() => warm(s.id)}
              onFocus={() => warm(s.id)}
            >
              <td>
                <div className="who">
                  <Avatar name={s.full_name} />
                  <div>
                    <strong>{s.full_name}</strong>
                    {s.review_count > 0 && <span className="flag" title="Has items to review" />}
                    {s.company && <div className="muted">{s.company}</div>}
                  </div>
                </div>
              </td>
              <td className="mono">{s.usn}</td>
              <td>
                {s.program || "—"}
                <div className="muted">{[s.school_code, s.specialization].filter(Boolean).join(" · ")}</div>
              </td>
              <td>{s.admission_year || "—"}</td>
              <td>
                <span className={`badge ${s.status}`}>{STATUS_LABEL[s.status]}</span>
                {s.graduation_year && (
                  <div className="muted">
                    {s.graduation_year}
                    {s.early_exit ? " · early exit" : ""}
                  </div>
                )}
              </td>
              <td className="wrap">{s.email ? <Email value={s.email} /> : "—"}</td>
              <td className="nowrap">{s.phone || "—"}</td>
              <td>
                {s.linkedin_url ? (
                  <a href={s.linkedin_url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                    {s.linkedin_other ? "Profile 1" : "Profile"}
                  </a>
                ) : (
                  <span className="muted">{s.linkedin_status === "not_searched" ? "—" : LINKEDIN_LABEL[s.linkedin_status]}</span>
                )}
                {s.linkedin_url && s.linkedin_status === "unverified" && <div className="muted">not verified</div>}
                {/* a second, different profile found for the same student: both are kept */}
                {s.linkedin_other?.map((other, i) => (
                  <div className="nowrap" key={other.url}>
                    <a href={other.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                      Profile {i + 2}
                    </a>
                    {other.status === "unverified" && <span className="muted"> · not verified</span>}
                  </div>
                ))}
              </td>
            </tr>
          ))}

          {rows && rows.length === 0 && (
            <tr className="empty">
              <td colSpan={COLUMNS.length}>No students match these filters.</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
