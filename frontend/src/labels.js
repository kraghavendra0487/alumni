export const STATUS_LABEL = { graduated: "Graduated", current: "Current student", unknown: "Unknown" };

// The status filter is a set of ticks. It is kept as one string, e.g. "current,graduated"
// (always in this order), and an empty string means "any status".
export const STATUS_KEYS = ["current", "graduated", "unknown"];
export const statusList = (value) => {
  const picked = String(value || "").split(",");
  return STATUS_KEYS.filter((s) => picked.includes(s));
};
export const toggleStatus = (value, status) => {
  const on = statusList(value);
  return STATUS_KEYS.filter((s) => (s === status ? !on.includes(s) : on.includes(s))).join(",");
};

export const CONTACT_LABEL = {
  phone: "Phone",
  personal_email: "Personal email",
  college_email: "College email",
  alumni_email: "Alumni email",
};

export const LINKEDIN_LABEL = {
  has: "Has a link",
  none: "No link",
  verified: "Verified",
  unverified: "Found, not verified",
  review: "Needs review",
  not_found: "Searched, not found",
  not_searched: "Never searched",
};

// Where a student's details come from: [name shown, the files it stands for].
export const SOURCE_LABEL = {
  admission: ["Admission data", "Admission data folder"],
  master_2027: ["Students master 2027", "Students-Master data 2027.xlsx"],
  graduation: ["Graduation lists", "Email folder"],
  alumni_ids: ["Alumni ID files", "Alumni folder"],
  alumni_master: ["Alumni master sheet", "RVU Alumni Master Sheet 2026.xlsx and the email id folder"],
  passout: ["Passout batch files", "Pod folder, 2023 to 2026 Passout Batch"],
  combined: ["Combined all batches", "Combined-ALL-BATCHES.xlsx"],
  data_xlsx: ["Data.xlsx", "Data.xlsx"],
  dashboard: ["LinkedIn dashboard", "alumni-linkedin-dashboard.xlsx"],
};

export const EFFORT_LABEL = {
  batch_search: "Batch search",
  dashboard: "Dashboard search",
  manual_list: "Manual list",
};

// Filters and their defaults. Anything equal to its default is left out of the URL.
export const DEFAULT_QUERY = {
  q: "",
  status: "",
  school: "",
  level: "",
  program_id: "",
  admission_year: "",
  graduation_year: "",
  gender: "",
  linkedin: "",
  employer: "",
  missing: "",
  review: "",
  early_exit: "",
  source: "",
  alumni_email: "",
  sort: "name",
  dir: "asc",
  page: 1,
  limit: 50,
};

export const FILTER_KEYS = [
  "q", "status", "school", "level", "program_id", "admission_year", "graduation_year",
  "gender", "linkedin", "employer", "missing", "review", "early_exit", "source", "alumni_email",
];

// Filters where several values can be chosen at once. Each is kept as one string,
// e.g. "SOB,SOCSE" (always sorted, so the same choice always gives the same text),
// and an empty string means "any".
export const MULTI_KEYS = [
  "school", "level", "program_id", "admission_year", "graduation_year", "gender", "linkedin", "employer", "missing",
  "source", "alumni_email",
];
const inOrder = (a, b) => a.localeCompare(b, "en", { numeric: true });
export const listOf = (value) => [...new Set(String(value ?? "").split(",").map((v) => v.trim()).filter(Boolean))].sort(inOrder);
export const toggleIn = (value, item) => {
  const on = listOf(value);
  const key = String(item);
  return (on.includes(key) ? on.filter((v) => v !== key) : [...on, key]).sort(inOrder).join(",");
};

export function queryToParams(query) {
  const params = new URLSearchParams();
  for (const [key, fallback] of Object.entries(DEFAULT_QUERY)) {
    // "undefined" happens only while the page is open across an update that adds a filter
    if (query[key] !== undefined && String(query[key]) !== String(fallback)) params.set(key, query[key]);
  }
  return params;
}

export function queryFromParams(params) {
  const query = { ...DEFAULT_QUERY };
  for (const key of Object.keys(DEFAULT_QUERY)) {
    if (params.has(key)) query[key] = params.get(key);
  }
  query.status = statusList(query.status).join(",");
  for (const key of MULTI_KEYS) query[key] = listOf(query[key]).join(",");
  query.page = Math.max(parseInt(query.page, 10) || 1, 1);
  query.limit = [25, 50, 100].includes(Number(query.limit)) ? Number(query.limit) : 50;
  return query;
}

export const studentsUrl = (query) => {
  const params = queryToParams(query);
  // always send paging explicitly so cache keys are stable
  params.set("page", query.page);
  params.set("limit", query.limit);
  return `/api/students?${params}`;
};

// The filter choices and their counts. The counts follow the filters in use,
// so the address carries the filters (but not sorting or paging).
export const facetsUrl = (query) => {
  const params = new URLSearchParams();
  for (const key of FILTER_KEYS) if (query[key]) params.set(key, query[key]);
  const text = params.toString();
  return text ? `/api/filters?${text}` : "/api/filters";
};
