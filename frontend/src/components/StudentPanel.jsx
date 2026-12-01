import { useEffect, useState } from "react";
import { fetchCached, getCached } from "../api.js";
import { CONTACT_LABEL, EFFORT_LABEL, LINKEDIN_LABEL, STATUS_LABEL } from "../labels.js";
import { CopyButton } from "./Markdown.jsx";
import Avatar from "./Avatar.jsx";

function Row({ label, children }) {
  if (children === null || children === undefined || children === "") return null;
  return (
    <div className="row">
      <span className="row-label">{label}</span>
      <span>{children}</span>
    </div>
  );
}

function ContactValue({ type, value }) {
  const href = type === "phone" ? `tel:${value}` : `mailto:${value}`;
  return <a href={href}>{value}</a>;
}

// "Admission data/2022 Batch student details.xlsx › B.Tech › STUDENT CONTACT · row 121"
function sourceText(src) {
  return [src.file, src.sheet, src.column].filter(Boolean).join(" › ") + (src.row ? ` · row ${src.row}` : "");
}

// One phone number or email: the value, a copy button, and the spreadsheet it came from.
function Contact({ contact: c }) {
  const [main, ...others] = c.sources || [];
  return (
    <div className="row contact">
      <span className="row-label">{CONTACT_LABEL[c.type]}</span>
      <span>
        <span className="contact-line">
          <ContactValue type={c.type} value={c.value} />
          {!c.is_primary && <span className="muted">(other)</span>}
          <CopyButton text={c.value} />
        </span>
        {main && <div className="source">Source: {sourceText(main)}</div>}
        {others.length > 0 && (
          <details className="source">
            <summary>
              Also in {others.length} other {others.length === 1 ? "place" : "places"}
            </summary>
            <ul>
              {others.map((src) => (
                <li key={`${src.file}|${src.sheet}|${src.row}`}>{sourceText(src)}</li>
              ))}
            </ul>
          </details>
        )}
      </span>
    </div>
  );
}

export default function StudentPanel({ id, onClose }) {
  const url = `/api/students/${id}`;
  const [student, setStudent] = useState(() => getCached(url) || null);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    setStudent(getCached(url) || null);
    setError("");
    fetchCached(url)
      .then((data) => live && setStudent(data))
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [url]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const s = student;

  return (
    <div className="overlay" onClick={onClose}>
      <aside className="panel" role="dialog" aria-modal="true" aria-label="Student details" onClick={(e) => e.stopPropagation()}>
        <div className="panel-bar">
          <button type="button" className="secondary close" onClick={onClose}>
            Close <kbd>Esc</kbd>
          </button>
        </div>

        {error && <p className="error">{error}</p>}
        {!s && !error && (
          <div className="skeleton-block">
            <span />
            <span />
            <span />
            <span />
          </div>
        )}

        {s && (
          <>
            <div className="panel-id">
              <Avatar name={s.full_name} large />
              <div>
                <h2>{s.full_name}</h2>
                <p className="panel-sub">
                  <span className="muted mono">{s.usn}</span>
                  <span className={`badge ${s.status}`}>{STATUS_LABEL[s.status]}</span>
                </p>
              </div>
            </div>

            <h3>Details</h3>
            <Row label="Program">{s.program}</Row>
            <Row label="School">{s.school}</Row>
            <Row label="Specialization">{s.specialization}</Row>
            <Row label="Joined">{s.admission_year}</Row>
            <Row label="Expected completion">{s.expected_completion_year}</Row>
            <Row label="Previous degree">{s.previous_degree}</Row>
            <Row label="Gender">{s.gender}</Row>
            <Row label="Date of birth">{s.date_of_birth}</Row>
            <Row label="Note">{s.name_note}</Row>

            <h3>Contact</h3>
            {s.contacts.length === 0 && <p className="muted">No contact details.</p>}
            {s.contacts.map((c) => (
              <Contact key={c.type + c.value} contact={c} />
            ))}

            {s.graduations.length > 0 && <h3>Graduation</h3>}
            {s.graduations.map((g) => (
              <div key={g.id} className="block">
                <Row label="Year">
                  {g.graduation_year}
                  {g.early_exit ? " (early exit)" : ""}
                </Row>
                <Row label="Degree">{g.degree}</Row>
                <Row label="Major">{g.major}</Row>
                <Row label="Minor">{g.minor}</Row>
                <Row label="CGPA">{g.cgpa}</Row>
                <Row label="Credits">{g.credits}</Row>
                <Row label="Rank / award">{g.rank_award}</Row>
              </div>
            ))}

            {s.linkedin.length > 0 && <h3>LinkedIn</h3>}
            {s.linkedin.map((l) => (
              <div key={l.id} className="block">
                <Row label={EFFORT_LABEL[l.effort]}>
                  {LINKEDIN_LABEL[l.status]}
                  {(l.in_list ?? l.is_preferred) ? " · shown in list" : ""}
                </Row>
                {l.url && (
                  <Row label="Link">
                    <a href={l.url} target="_blank" rel="noreferrer">
                      {l.url}
                    </a>
                  </Row>
                )}
                <Row label="Education">{l.education_line}</Row>
                <Row label="Evidence">{l.evidence}</Row>
                <Row label="Note">{l.note}</Row>
              </div>
            ))}

            {s.employment.length > 0 && <h3>Employment</h3>}
            {s.employment.map((e) => (
              <div key={e.id} className="block">
                <Row label="Company">{e.company}</Row>
                <Row label="Role">{e.role}</Row>
                <Row label="From LinkedIn">{e.description}</Row>
                <Row label="Job type">{e.job_type}</Row>
                <Row label="Internship">{[e.internship_duration, e.internship_stipend].filter(Boolean).join(" · ")}</Row>
                <Row label="Salary">{e.salary}</Row>
                <Row label="Offer letter">{e.offer_status}</Row>
              </div>
            ))}

            {s.review.length > 0 && <h3>To review</h3>}
            {s.review.map((r, i) => (
              <p key={i} className="review">
                {r.detail}
              </p>
            ))}
          </>
        )}
      </aside>
    </div>
  );
}
