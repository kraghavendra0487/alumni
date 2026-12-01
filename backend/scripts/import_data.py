"""Merge the spreadsheets in /Data into the SQLite database.

Run from the project root:   npm run import
(or:  python backend/scripts/import_data.py)

The import rebuilds every table from the spreadsheets each time it runs,
so it is safe to run again after the spreadsheets change.

Left out on purpose: passwords, parents' email addresses and certificate
serial / hologram numbers.
"""
import datetime
import difflib
import json
import os
import re
import sqlite3
import sys
import warnings
from collections import Counter, defaultdict

import openpyxl

warnings.filterwarnings("ignore")

HERE = os.path.dirname(os.path.abspath(__file__))
BACKEND = os.path.dirname(HERE)
ROOT = os.path.dirname(BACKEND)
DATA_DIR = os.path.join(ROOT, "Data")
DB_PATH = os.environ.get("ALUMNI_DB") or os.path.join(BACKEND, "data", "alumni.db")
SCHEMA_PATH = os.path.join(BACKEND, "schema.sql")
SUMMARY_PATH = os.path.join(BACKEND, "summary.sql")

TABLES = ["student_summary", "review_items", "source_rows", "employment", "linkedin_profiles",
          "graduations", "contacts", "students", "programs", "alumni",
          # Dropped so that it comes back empty: that is how the backend sees that an import ran
          # and puts the admin-mode changes back (backend/admin.js). The tables admin_changes and
          # admin_proposals must never be added to this list.
          "import_marker"]

# Sheets that are charts / summaries built from other sheets, not data.
SKIP_SHEETS = {"Dashboard", "Companies", "People by Company", "Read me", "Summary", "Verified Only"}

SCHOOLS = {
    "SOCSE": "School of Computer Science and Engineering",
    "SOB": "School of Business",
    "SODI": "School of Design and Innovation",
    "SOL": "School of Law",
    "SOLAS": "School of Liberal Arts and Sciences",
    "SOEPP": "School of Economics and Public Policy",
    "SOFMCA": "School of Film, Media and Creative Arts",
}

# (level, code inside the USN) -> (degree name, school code)
PROGRAMS = {
    ("UG", "BAE"): ("B.A. Economics", "SOEPP"),
    ("UG", "BAL"): ("B.A. LL.B.", "SOL"),
    ("UG", "BBA"): ("BBA", "SOB"),
    ("UG", "BBL"): ("BBA LL.B.", "SOL"),
    ("UG", "BCA"): ("BCA", "SOCSE"),
    ("UG", "BDE"): ("B.Des.", "SODI"),
    ("UG", "BLA"): ("B.A. / B.Sc. Liberal Arts", "SOLAS"),
    ("UG", "BSC"): ("B.Sc. Computer Science", "SOCSE"),
    ("UG", "COM"): ("B.Com.", "SOB"),
    ("UG", "CSE"): ("B.Tech.", "SOCSE"),
    ("UG", "AFI"): ("B.A. Film, Media and Creative Arts", "SOFMCA"),
    ("UG", "ALA"): ("B.A. Liberal Arts", "SOLAS"),
    ("UG", "SCR"): ("B.Sc. Criminology, Cyber Law and Forensic Science", "SOL"),
    ("UG", "SCS"): ("B.Sc. Computer Science", "SOCSE"),
    ("UG", "SEC"): ("B.Sc. Economics", "SOEPP"),
    ("UG", "SFI"): ("B.Sc. Film, Media and Creative Arts", "SOFMCA"),
    ("UG", "SLA"): ("B.Sc. Liberal Arts", "SOLAS"),
    ("PG", "LLM"): ("LL.M.", "SOL"),
    ("PG", "MAE"): ("M.A. Economics", "SOEPP"),
    ("PG", "MDE"): ("M.Des.", "SODI"),
    ("PG", "MTE"): ("M.Tech. Data Science", "SOCSE"),
    ("PG", "AFI"): ("M.A. Film, Media and Cultural Studies", "SOFMCA"),
    ("PG", "CSE"): ("M.Tech.", "SOCSE"),
    ("PG", "MBA"): ("MBA", "SOB"),
    ("PG", "SEC"): ("M.Sc. Economics", "SOEPP"),
    ("PG", "SPS"): ("M.Sc. Psychology", "SOLAS"),
    ("Executive", "MBA"): ("Executive MBA", None),
    ("PhD", "PHD"): ("Ph.D.", None),
}
EXEC_SCHOOL = "School for Continuing Education and Professional Studies"


# ---------------------------------------------------------------- helpers

def s(v):
    """Cell value as trimmed single-spaced text."""
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    return " ".join(str(v).split())


def blank(v):
    return s(v).upper() in ("", "NA", "N/A", "NIL", "NONE", "-", "--", "NULL")


def canon(heading):
    """Map a column heading to one of our field names (None = ignore)."""
    x = re.sub(r"[.]1$", "", heading.lower()).strip()
    if not x:
        return None
    if "usn" in x: return "usn"
    if "new linkedin" in x: return "li_url2"
    if "linkedin" in x: return "li_url"
    if x == "new status": return "li_status2"
    if x == "status": return "li_status"
    if "interveiw" in x or "interview" in x: return "interview"
    if "offer letter satus" in x or "offer letter status" in x: return "offer_status"
    if "placement declaration" in x or "upload offer" in x: return "ignored"
    if "password" in x: return "secret"
    if "parent" in x: return "secret"
    if "hologram" in x or "serial no" in x: return "secret"
    if "alumni" in x and "email" in x: return "email"
    if "email" in x or "emai id" in x: return "email"
    if "contact" in x or "phone" in x or "mobile" in x: return "phone"
    if "gender" in x: return "gender"
    if x == "dob" or "date of birth" in x: return "dob"
    if "cgpa" in x: return "cgpa"
    if "credits" in x: return "credits"
    if "award" in x: return "award"
    if "rank" in x: return "rank"
    if "minor" in x: return "minor"
    if "completed graduate" in x: return "previous_degree"
    if "special" in x or "major" in x or x == "in": return "specialization"
    if "completion year" in x: return "completion_year"
    if "batch year" in x: return "batch_year"
    if "admission year" in x: return "ignored"
    if x in ("school/sheet", "source file", "sheet"): return "origin"
    if "program" in x or x.startswith("course") or "degree" in x: return "program"
    if "company" in x: return "company"
    if "employer" in x: return "employer"
    if "role/" in x or "designation" in x: return "role"
    if "current workplace" in x: return "workplace"
    if "opportunit" in x: return "ignored"
    if "job type" in x: return "job_type"
    if "internship duration" in x: return "internship_duration"
    if "stipend" in x: return "internship_stipend"
    if "ctc" in x: return "salary"
    if "evidence" in x: return "evidence"
    if "match score" in x: return "match_score"
    if x == "notes": return "spot_note"
    if "education line" in x: return "education_line"
    if x == "note": return "note"
    if "pdc issue" in x or x == "signature": return "ignored"
    if x == "first name": return "first_name"
    if x == "middle name": return "middle_name"
    if x == "last name": return "last_name"
    if re.match(r"(s[lr][. ]*(no)?[.]?$)|unnamed", x): return "ignored"
    if "name" in x and "school" not in x and "group" not in x and "@" not in x: return "name"
    return None


def is_usn_heading(text):
    return re.fullmatch(r"usn\s*(no)?\s*[.]?([.]1)?", text.strip().lower()) is not None


def fallback_header(rows):
    best, bi = -1, 0
    for i, r in enumerate(rows[:15]):
        n = sum(1 for v in r if s(v) and len(s(v)) < 45 and not re.fullmatch(r"[0-9.]+", s(v)))
        if n > best:
            best, bi = n, i
    return bi


USN_OK = re.compile(r"^[0-9]?R[VU][A-Z0-9]{6,12}$")
USN_OLD = re.compile(r"^([123])RVU(\d\d)L?([A-Z]{3})(\d{3})$")
USN_NEW = re.compile(r"^([123])RU([ABE])(\d\d)([A-Z]{3})(\d{4})$")
USN_LOOSE = re.compile(r"(\d\d)([A-Z]{3})(\d+)$")


def clean_usn(v):
    u = re.sub(r"\s+", "", s(v)).upper()
    return u if USN_OK.match(u) and re.search(r"\d", u) else None


def parse_usn(u, program_text=""):
    """-> (level, code, admission_year, serial) ; any part may be None."""
    m = USN_OLD.match(u)
    if m:
        level = {"1": "UG", "2": "PG", "3": "PhD"}[m.group(1)]
        return level, m.group(3), 2000 + int(m.group(2)), int(m.group(4))
    m = USN_NEW.match(u)
    if m:
        level = {"A": "UG", "B": "PG", "E": "Executive"}[m.group(2)]
        return level, m.group(4), 2000 + int(m.group(3)), int(m.group(5))
    if "PHD" in u or u.startswith("3RVU"):
        return "PhD", "PHD", None, None
    m = USN_LOOSE.search(u)
    if m:
        code = m.group(2)
        levels = [lv for (lv, c) in PROGRAMS if c == code]
        level = levels[0] if len(levels) == 1 else None
        if level is None and levels:
            level = "PG" if program_text.strip().lower().startswith(("m", "ll.m", "llm")) else "UG"
        return level, code, 2000 + int(m.group(1)), int(m.group(3))
    return None, None, None, None


NAME_PREFIXES = {"md", "sk", "dr"}       # Mohammed / Shaik / Doctor written short in front of a name


def clean_name(v):
    """-> (name in title case, bracketed note or None)."""
    t = s(v)
    notes = re.findall(r"\(([^)]*)\)", t)
    t = re.sub(r"\([^)]*\)", " ", t)
    t = re.sub(r"[.,]+", " ", t)                      # "Jayasmitha.V" -> "Jayasmitha V"
    t = re.sub(r"(?<![A-Za-z])\d+(?![A-Za-z])", " ", t)   # a "0" typed where there is no middle or last name
    t = " ".join(t.split()).strip(" -")
    if not t:
        return "", None
    words = []
    tokens = t.title().split()
    for i, w in enumerate(tokens):
        # initials typed together: "Hs" -> "H S" (a short word without a vowel is not a name)
        prefix = w.lower() in NAME_PREFIXES and i + 1 < len(tokens) and len(tokens[i + 1]) >= 3
        if 2 <= len(w) <= 3 and w.isalpha() and not re.search(r"[aeiou]", w, re.I) and not prefix:
            words.extend(w.upper())
        else:
            words.append(w)
    return " ".join(words), ("; ".join(n.strip() for n in notes if n.strip()) or None)


def better_spaced(name, variants):
    """Another file may write the same name with its initials, or two joined words, apart."""
    words = name.split()
    joined = len(words) == 1 and len(name) >= 10
    short = [w for w in words if 2 <= len(w) <= 3]
    if not joined and not short:
        return name
    letters = re.sub(r"[^a-z]", "", name.lower())
    long_words = [w for w in words if len(w) > 3]
    best = name
    for v in variants:
        if not re.fullmatch(r"[A-Za-z ]+", v):
            continue
        if re.sub(r"[^a-z]", "", v.lower()) != letters or len(v.split()) <= len(best.split()):
            continue
        if joined or all(w in v.split() for w in long_words):
            best = v
    return best


def name_key(name):
    t = re.sub(r"\([^)]*\)", " ", name.lower())
    return " ".join(sorted(re.findall(r"[a-z]+", t)))


def names_compatible(a, b):
    """True when every word of the shorter name is (the start of) a word in the longer one."""
    ta, tb = name_key(a).split(), name_key(b).split()
    if not ta or not tb:
        return False
    short, long_ = (ta, tb) if len(ta) <= len(tb) else (tb, ta)
    for w in short:
        if len(w) < 3:
            if w not in long_:
                return False
        elif not any(x.startswith(w) or (len(x) >= 3 and w.startswith(x)) for x in long_):
            return False
    return any(len(w) >= 3 for w in short)


def clean_gender(v):
    t = s(v).lower()
    return {"m": "Male", "male": "Male", "f": "Female", "female": "Female"}.get(t)


def clean_date(v):
    if isinstance(v, datetime.datetime):
        return v.date().isoformat()
    if isinstance(v, datetime.date):
        return v.isoformat()
    t = s(v)
    if not t:
        return None
    for fmt in ("%d-%m-%Y", "%d/%m/%Y", "%d.%m.%Y", "%Y-%m-%d", "%d-%b-%Y", "%d %b %Y", "%d-%m-%y", "%d/%m/%y"):
        try:
            d = datetime.datetime.strptime(t, fmt).date()
            if 1940 <= d.year <= 2015:
                return d.isoformat()
        except ValueError:
            pass
    return None


def clean_phones(v):
    out = []
    for part in re.split(r"[,/;&]|\bor\b", s(v)):
        d = re.sub(r"\D", "", part)
        if len(d) == 12 and d.startswith("91"):
            d = d[2:]
        if len(d) == 11 and d[0] == "0" and d[1] in "6789":
            d = d[1:]
        if 8 <= len(d) <= 12 and d not in out:
            out.append(d)
    return out


EMAIL_RE = re.compile(r"[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+")


# gmail.com typed wrongly. None of these is a real mail service, so the address is corrected.
GMAIL_TYPOS = {"gamil.com", "gmal.com", "gmai.com", "gmali.com", "gmial.com", "gmailc.om", "gnail.com",
               "gmail.vom", "gmail.comr", "gmaik.com", "gmnail.com", "gmil.com", "gmaiil.com"}


def clean_emails(v):
    out = []
    for e in EMAIL_RE.findall(s(v).lower()):
        e = e.strip(".")
        local, domain = e.split("@", 1)
        if domain in GMAIL_TYPOS:
            domain = "gmail.com"
            e = local + "@gmail.com"
        if domain.endswith("rvu.edu.in"):
            kind = "alumni_email" if re.search(r"alu\d\d$", local) else "college_email"
        else:
            kind = "personal_email"
        if (kind, e) not in out:
            out.append((kind, e))
    return out


SMALL_WORDS = {"and", "of", "in", "for", "the", "to", "with"}
ACRONYMS = {"AI", "ML", "AIML", "ACCA", "IR", "HR", "OB", "UX", "UI", "IEPD", "CSE", "EVS", "GFM", "DS", "IT"}


def smart_title(text):
    """ALL-CAPS wording -> normal capitals. Wording typed in mixed case is left alone."""
    if text != text.upper() or text in ACRONYMS:
        return text
    count = [0]

    def fix(m):
        w = m.group(0)
        count[0] += 1
        if w in ACRONYMS:
            return w
        if w.lower() in SMALL_WORDS and count[0] > 1:
            return w.lower()
        return w.capitalize()
    return re.sub(r"[A-Za-z]+", fix, text)


# lower-case wording -> the one wording used for it
SPEC_WORDING = {
    "psycology": "Psychology", "evs": "Environmental Science",
    "politics & ir": "Politics and International Relations",
    "hr & ob": "Human Resources and Organisational Behaviour",
    "human resources and organizational behavior": "Human Resources and Organisational Behaviour",
    "human resource & organisational behaviour": "Human Resources and Organisational Behaviour",
    "human resource and organisational behaviour": "Human Resources and Organisational Behaviour",
    "mba - regular": "Regular", "mba-regular": "Regular",
    "gfm": "Global Financial Markets", "mba global financial markets": "Global Financial Markets",
    "ai&ds": "AI and Data Science", "mba - ai & data science": "AI and Data Science",
    "artificial intelligence and data science": "AI and Data Science",
    "ai/ml": "AIML", "cse - aiml": "AIML",
    "datascience": "Data Science", "cloud-computing": "Cloud Computing", "cloud": "Cloud Computing",
    "cybersecurity": "Cyber Security",
    "cse": "Computer Science and Engineering", "computer science & engineering": "Computer Science and Engineering",
    "computer science engineering": "Computer Science and Engineering",
    "computer science (cse)": "Computer Science and Engineering",
    "b.tech (hons.) cse": "Computer Science and Engineering",
    "btech (hons.) in computer science": "Computer Science and Engineering",
    "b.tech (cse) . hons": "Computer Science and Engineering", "socse -btech": "Computer Science and Engineering",
    "ux design": "User Experience Design", "ui/ux": "User Experience Design", "ui/ux design": "User Experience Design",
    "product": "Product Design", "communication": "Communication Design",
    "spatial & interior design": "Spatial and Interior Design",
    "acca": "International Accounting (ACCA)", "international accounting": "International Accounting (ACCA)",
    "international accounting (acca)": "International Accounting (ACCA)",
    "stock trading": "Stock Trading and Wealth Management",
    "intellectual property rights & technology law": "Intellectual Property Rights and Technology Law",
    "minor in fintech(non-socse)": "Fintech (non-SoCSE)", "socse-fintech": "Fintech (SoCSE)",
    "ai & data science": "AI and Data Science", "ai& data science": "AI and Data Science",
    "artificial intelligence & data science": "AI and Data Science",
    "transdisplinary design": "Transdisciplinary Design",
}
NOT_A_SPECIALIZATION = {"hons", "major english"}


def clean_wording(v, minor=False):
    """Specialization / major / minor as one consistent wording, or None when it is not one."""
    t = s(v)
    if not t or t.lower() in NOT_A_SPECIALIZATION:
        return None
    if t.lower() in SPEC_WORDING:
        return SPEC_WORDING[t.lower()]
    if minor:
        t = re.sub(r"^minor in ", "", t, flags=re.I)
    t = smart_title(t)
    return SPEC_WORDING.get(t.lower(), t)


def clean_rank(text):
    """'GOLD 1ST RANK', 'Rank 1, GOLD', '1st Rank-Gold Medal' -> 'Rank 1 (Gold)'."""
    number = re.search(r"\d+", text)
    left = re.sub(r"\d+|st|nd|rd|th|rank|gold|silver|bronze|medal|[\s,\-]", "", text.lower())
    if not number or left:
        return text
    medal = re.search(r"gold|silver|bronze", text, re.I)
    return "Rank %d" % int(number.group(0)) + (" (%s)" % medal.group(0).title() if medal else "")


def same_wording(values):
    """{value: the most used spelling among values that differ only in capitals}."""
    groups = defaultdict(Counter)
    for v in values:
        if v:
            groups[v.lower()][v] += 1
    return {v: max(c.items(), key=lambda kv: (kv[1], kv[0] != kv[0].upper(), sum(ch.isupper() for ch in kv[0]), kv[0]))[0]
            for c in groups.values() for v in c}


def to_float(v):
    try:
        return float(s(v))
    except ValueError:
        return None


def to_year(v):
    f = to_float(v)
    return int(f) if f and 2015 <= f <= 2035 else None


def linkedin_slug(url):
    m = re.search(r"linkedin\.com/(?:in|pub)/([^/?#\s]+)", url.lower())
    return m.group(1).strip("/") if m else url.lower().strip("/ ")


RVU_RE = re.compile(r"\brv\s*university\b|\brvu\b", re.I)


def profile_names_rvu(evidence):
    """True when the search result for the picked profile itself mentions RV University."""
    own = re.split(r"\bView\b|\bConsultez\b", evidence or "", maxsplit=1)[0]
    return RVU_RE.search(own) is not None


def slug_words(url):
    """The name written in a LinkedIn address, e.g. ".../in/asha-rao-12ab34cd5" -> "asha rao"."""
    tokens = linkedin_slug(url).split("-")
    digits = r"\d*" if len(tokens) == 1 else r"\d{0,4}"   # "asharao2003" is a name, "12ab34cd5" is an id
    words = []
    for token in tokens:
        m = re.fullmatch(r"([a-z]+)" + digits, token)
        if m:
            words.append(m.group(1))
    return " ".join(words)


def split_joined(word, vocabulary):
    """"asharao" -> ["asha", "rao"] when it is made up of words from the other name; else [word]."""
    if word in vocabulary:
        return [word]

    def cut(rest):
        if not rest:
            return []
        for v in sorted(set(vocabulary), key=len, reverse=True):
            if rest.startswith(v):
                tail = cut(rest[len(v):])
                if tail is not None:
                    return [v] + tail
        return None

    parts = cut(word)
    if parts and any(len(x) >= 3 for x in parts):
        return parts
    for v in sorted(set(vocabulary), key=len, reverse=True):      # "asharao" with only "asha" known
        if len(v) >= 4 and word.startswith(v) and len(word) - len(v) >= 3:
            return [v, word[len(v):]]
    return [word]


# words in a LinkedIn address that are not part of the person's name
SLUG_NOISE = {"mba", "phd", "cse", "llb", "llm", "adv", "dr", "prof", "mr", "ms", "mrs", "er", "ca",
              "designs", "design", "official"}


def same_word(a, b):
    """The same word, one cut a letter or two short, or spelled very nearly the same."""
    if a == b:
        return True
    short, long_ = sorted((a, b), key=len)
    if len(short) >= 4 and long_.startswith(short) and len(long_) - len(short) <= 2:
        return True
    return len(short) >= 5 and difflib.SequenceMatcher(None, a, b).ratio() >= 0.85


def slug_name_check(url, name):
    """Does the name written in a LinkedIn address fit the student's name?
    -> "fits", "differs", or "unknown" (the address has no name in it, only initials or digits)."""
    original = [w for w in slug_words(url).split() if w not in SLUG_NOISE]
    words = name_key(name).split()
    if not words or not any(len(w) >= 4 for w in original):
        return "unknown"
    if same_letters(" ".join(original), name):
        return "fits"
    written = [x for w in original for x in split_joined(w, words)]
    written = [w for w in dict.fromkeys(written) if w not in SLUG_NOISE]     # "asha-asha" is just "asha"
    words = [x for w in words for x in split_joined(w, written)]

    def initials_apart(tokens):         # "hc" -> "h", "c"
        out = []
        for w in tokens:
            out.extend(w if 2 <= len(w) <= 3 and not re.search(r"[aeiou]", w) else [w])
        return out

    a, b = initials_apart(written), initials_apart(words)
    matched = 0
    for x in [x for x in a if len(x) > 1]:              # whole words first
        y = next((y for y in b if len(y) > 1 and same_word(x, y)), None)
        if y is not None and x in a:
            a.remove(x)
            b.remove(y)
            matched += 1
    for mine, theirs in ((a, b), (b, a)):               # then an initial for a word that starts with it
        for x in [x for x in mine if len(x) == 1]:
            y = next((y for y in theirs if y.startswith(x)), None)
            if y is not None and x in mine:
                mine.remove(x)
                theirs.remove(y)
    if matched and (not a or not b):                    # one of the two names is fully accounted for
        return "fits"
    if len(original) == 1 and any(len(w) >= 5 and 0 < original[0].find(w) for w in name_key(name).split()):
        return "fits"                                   # a handle built around the name: "iamasharao"
    return "differs"


def same_letters(a, b):
    """True when two names are made of exactly the same letters (ignores order, spaces and dots)."""
    return sorted(re.sub(r"[^a-z]", "", a.lower())) == sorted(re.sub(r"[^a-z]", "", b.lower()))


def slug_fits_name(url, name):
    """True when the name written in a LinkedIn address fits the student's name."""
    return slug_name_check(url, name) == "fits"


def classify(rel):
    """-> (kind, extra) for a file path relative to /Data, or None to skip."""
    low = rel.lower()
    if low.startswith("pod/admission data/"):
        return None                                   # copies of files loaded from elsewhere
    if low.startswith("admission data/"):
        return "admission", None
    if low.startswith("alumni/"):
        year = 2026 if "2026" in rel else 2025 if "2025" in rel else 2024
        return "alumni_ids", year
    if low.startswith("email/"):
        if "m.des graduate" in low:
            return "graduation", 2023
        year = 2026 if "2026_graduates" in low else 2025 if "2025" in low else 2024
        return "graduation", year
    if low == "data.xlsx":
        return "data_xlsx", None
    if "passout batch" in low:
        return "passout", int(re.search(r"(20\d\d) passout", low).group(1))
    if "combined-all-batches" in low:
        return "combined", None
    if "alumni master sheet" in low:
        return "alumni_master", None
    if low.startswith("email id/"):
        return "alumni_master_split", None
    if low.startswith("linkedin/"):
        return "dashboard", None
    if "students-master data 2027" in low:
        return "master_2027", None
    return "unclassified", None


# Lower number = more trusted source for that kind of value.
NAME_RANK = {"graduation": 0, "admission": 1, "master_2027": 2, "passout": 3, "alumni_ids": 4,
             "alumni_master_split": 5, "alumni_master": 6, "data_xlsx": 7, "combined": 8, "dashboard": 9}
DETAIL_RANK = {"graduation": 0, "alumni_master_split": 1, "alumni_master": 2, "master_2027": 3,
               "passout": 4, "data_xlsx": 5, "admission": 6, "alumni_ids": 7, "combined": 8, "dashboard": 9}
PHONE_RANK = {"master_2027": 0, "passout": 1, "data_xlsx": 2, "alumni_master_split": 3,
              "alumni_master": 4, "admission": 5}
EMAIL_RANK = {"master_2027": 0, "alumni_master_split": 1, "alumni_master": 2, "passout": 3,
              "graduation": 4, "alumni_ids": 5, "data_xlsx": 6, "combined": 7, "admission": 8}


# ---------------------------------------------------------------- reading

READ_FIXES = Counter()      # corrections made while reading, for the report


def is_date_cell(v):
    return isinstance(v, (datetime.date, datetime.datetime))


def fix_file(rows, kind):
    """Repairs two mistakes found in the graduation lists.

    1. Gender and date of birth typed under each other's heading (one sheet).
    2. Day and month swapped. The dates were typed as day-month-year, and the spreadsheet
       program read them as month-day-year: every date it could read that way became a date
       cell with the two swapped, and every date with a day above 12 stayed as text. A file
       that has exactly that pattern gets its date cells swapped back.
    """
    for o in rows:
        g = [v for v in o["values"].get("gender", []) if not blank(v)]
        d = [v for v in o["values"].get("dob", []) if not blank(v)]
        if g and d and all(clean_gender(v) for v in d) and not any(clean_gender(v) for v in g) \
                and all(is_date_cell(v) or clean_date(v) for v in g):
            o["values"]["gender"], o["values"]["dob"] = d, g
            READ_FIXES["rows where gender and date of birth were under each other's heading"] += 1
    if kind != "graduation":
        return
    cells = [v for o in rows for v in o["values"].get("dob", []) if not blank(v)]
    dates = [v for v in cells if is_date_cell(v)]
    day_first_text = [v for v in cells if not is_date_cell(v)
                      and re.match(r"(1[3-9]|2\d|3[01])[-/.]\d{1,2}[-/.]\d{4}$", s(v))]
    if len(dates) >= 5 and len(day_first_text) >= 5 and all(v.day <= 12 for v in dates):
        for o in rows:
            if "dob" in o["values"]:
                o["values"]["dob"] = [v.replace(month=v.day, day=v.month) if is_date_cell(v) else v
                                      for v in o["values"]["dob"]]
        READ_FIXES["dates of birth with day and month swapped back"] += sum(1 for v in dates if v.day != v.month)


def read_workbooks():
    """Read every spreadsheet into raw rows + 'observations' (one per data row)."""
    raw_rows, observations, skipped_files, loaded_files = [], [], [], []
    for folder, _, names in os.walk(DATA_DIR):
        for fname in sorted(names):
            if not fname.lower().endswith((".xlsx", ".xlsm")) or fname.startswith("~$"):
                continue
            rel = os.path.relpath(os.path.join(folder, fname), DATA_DIR).replace(os.sep, "/")
            what = classify(rel)
            if what is None:
                skipped_files.append((rel, "copy of a file loaded from another folder"))
                continue
            kind, extra = what
            if kind == "unclassified":
                skipped_files.append((rel, "not recognised - nothing imported from it"))
                continue
            loaded_files.append(rel)
            wb = openpyxl.load_workbook(os.path.join(folder, fname), read_only=True, data_only=True)
            start = len(observations)
            for ws in wb.worksheets:
                if ws.title in SKIP_SHEETS:
                    continue
                rows = [list(r) for r in ws.iter_rows(values_only=True)]
                read_sheet(rel, ws.title, kind, extra, rows, raw_rows, observations)
            fix_file(observations[start:], kind)
    return raw_rows, observations, loaded_files, skipped_files


def read_sheet(rel, sheet, kind, extra, rows, raw_rows, observations):
    has_usn_heading = any(any(is_usn_heading(s(v)) for v in r) for r in rows[:60])
    fallback = None if has_usn_heading else fallback_header(rows)
    columns, headings, degree_title = None, None, None
    for i, row in enumerate(rows):
        texts = [s(v) for v in row]
        if not any(texts):
            continue
        is_header = any(is_usn_heading(t) for t in texts) if has_usn_heading else (i == fallback)
        if is_header:
            headings = texts
            columns = [canon(t) for t in texts]
            # blank-heading columns to the right of a parents' email column are more parents' emails
            for j, t in enumerate(texts):
                if "parent" in t.lower():
                    for k in range(j + 1, len(texts)):
                        if not texts[k]:
                            columns[k] = "secret"
            continue
        if columns is None:
            joined = " ".join(t for t in texts if t)
            m = re.search(r"Degree Awarded\s*:?\s*:?\s*(.+)", joined, re.I)
            if m and joined.isascii():
                degree_title = m.group(1).strip(" :")
            continue
        if sum(1 for t in texts if t) < 2:
            joined = " ".join(t for t in texts if t)
            m = re.search(r"Degree Awarded\s*:?\s*:?\s*(.+)", joined, re.I)
            if m and joined.isascii():
                degree_title = m.group(1).strip(" :")
            continue
        joined = " ".join(t for t in texts if t)
        m = re.match(r"\s*(?:Name of the School|Degree Awarded)\b", joined, re.I)
        if m:
            m2 = re.search(r"Degree Awarded\s*:?\s*:?\s*(.+)", joined, re.I)
            if m2 and joined.isascii():
                degree_title = m2.group(1).strip(" :")
            continue

        values = defaultdict(list)       # field -> non-empty raw cell values, left to right
        raw = {}
        for j, cell in enumerate(row):
            field = columns[j] if j < len(columns) else None
            text = s(cell)
            if not text:
                continue
            heading = headings[j] if j < len(headings) and headings[j] else "column %d" % (j + 1)
            if field == "secret":
                continue
            key = heading
            n = 2
            while key in raw:
                key = "%s (%d)" % (heading, n)
                n += 1
            raw[key] = cell.isoformat() if isinstance(cell, (datetime.date, datetime.datetime)) else text
            if field is None and (j >= len(headings) or not headings[j]) and clean_gender(cell):
                field = "gender"
            if field and field != "ignored":
                values[field].append(cell)

        usn = None
        for v in values.get("usn", []):
            usn = clean_usn(v)
            if usn:
                break
        name_text = s(values["name"][0]) if values.get("name") else ""
        if not name_text:
            parts = [s(values[f][0]) for f in ("first_name", "middle_name", "last_name")
                     if values.get(f) and not blank(values[f][0])]
            name_text = " ".join(parts)
        if not usn and not name_text:
            continue
        if not usn and not re.search(r"[A-Za-z]{2}", name_text):
            continue

        # "source" is what the list page filters on. The per-school files in "email id/" are
        # the alumni master sheet split up, so they count as the same source.
        raw_rows.append({"file": rel, "sheet": sheet, "row": i + 1, "data": raw,
                         "source": "alumni_master" if kind == "alumni_master_split" else kind})
        observations.append({
            "raw_index": len(raw_rows) - 1, "file": rel, "sheet": sheet, "row": i + 1,
            "kind": kind, "extra": extra, "usn": usn, "name_text": name_text,
            "values": values, "degree_title": degree_title,
        })


def first(obs, field):
    for v in obs["values"].get(field, []):
        if not blank(v):
            return v
    return None


# Files that are copies of each other count as one voice.
SOURCE_FAMILY = {"data_xlsx": "passout", "combined": "passout", "alumni_master_split": "alumni_master"}


def pick_gender(obs_list):
    """Gender by agreement between files. A file that contradicts itself has no say. When the
    files are split evenly the current-student master list decides; without it, it stays empty.
    -> (gender or None, True when the files disagree and it could not be settled)"""
    said = defaultdict(set)
    for o in obs_list:
        for v in o["values"].get("gender", []):
            g = clean_gender(v)
            if g:
                said[SOURCE_FAMILY.get(o["kind"], o["kind"])].add(g)
    if not said:
        return None, False
    votes = Counter(next(iter(v)) for v in said.values() if len(v) == 1).most_common()
    if votes and (len(votes) == 1 or votes[0][1] > votes[1][1]):
        return votes[0][0], False
    master = said.get("master_2027", set())
    if len(master) == 1:
        return next(iter(master)), False
    return None, True


# ---------------------------------------------------------------- merging

def main():
    if not os.path.isdir(DATA_DIR):
        sys.exit("Data folder not found: " + DATA_DIR)
    print("Reading spreadsheets from", DATA_DIR, "...")
    raw_rows, observations, loaded_files, skipped_files = read_workbooks()
    report = []
    review = []     # (kind, usn or None, raw_index or None, detail): only what the import cannot settle itself
    settled = Counter()   # what the import decided on its own, for the report

    # ---- 1. settle the USNs ------------------------------------------------
    by_usn = defaultdict(list)
    for o in observations:
        if o["usn"]:
            by_usn[o["usn"]].append(o)

    def best_name(obs_list):
        ranked = sorted((o for o in obs_list if o["name_text"]), key=lambda o: NAME_RANK.get(o["kind"], 99))
        return ranked[0]["name_text"] if ranked else ""

    parsed = {}
    for usn, obs_list in by_usn.items():
        ptext = next((s(first(o, "program")) for o in obs_list if first(o, "program")), "")
        parsed[usn] = parse_usn(usn, ptext)

    # USNs written in a non-standard way that are really an existing student
    proper = {u for u in by_usn if USN_OLD.match(u) or USN_NEW.match(u)}

    # A new-style number typed with the old prefix ("1RVU24SCR0073") is that number in the new
    # style ("1RUA24SCR0073"). When the new-style number already exists, the next step decides.
    for u in [u for u in by_usn if u not in proper]:
        m = re.fullmatch(r"([12])RVU(\d\d)([A-Z]{3})(\d{4})", u)
        if not m or int(m.group(2)) < 24:
            continue
        levels = [lv for (lv, c) in PROGRAMS if c == m.group(3) and lv in ("UG", "PG")]
        letter = {"UG": "A", "PG": "B"}[levels[0]] if len(levels) == 1 else ("A" if m.group(1) == "1" else "B")
        new = "1RU%s%s%s%s" % (letter, m.group(2), m.group(3), m.group(4))
        if new in by_usn:
            # the same student when the two names agree once initials are read as initials
            written = "https://www.linkedin.com/in/" + "-".join(name_key(best_name(by_usn[u])).split())
            if slug_name_check(written, best_name(by_usn[new])) == "fits":
                for o in by_usn.pop(u):
                    o["usn"] = new
                    by_usn[new].append(o)
                parsed.pop(u, None)
                settled["USN typing mistakes merged into the right student"] += 1
            continue
        for o in by_usn[u]:
            o["usn"] = new
        by_usn[new] = by_usn.pop(u)
        parsed.pop(u, None)
        parsed[new] = parse_usn(new)
        proper.add(new)
        settled["USNs typed with the old prefix, rewritten in the new style"] += 1
    lookup = defaultdict(list)
    for u in proper:
        level, code, year, serial = parsed[u]
        lookup[(code, year, serial)].append(u)
    alias = {}
    for u in list(by_usn):
        if u in proper:
            continue
        fixed = u[:-4] + u[-4:].replace("O", "0")
        candidates = []
        if fixed != u and fixed in proper:
            candidates = [fixed]
        else:
            level, code, year, serial = parsed[u]
            if code and serial is not None:
                candidates = lookup.get((code, year, serial), [])
        key = name_key(best_name(by_usn[u]))
        same = [c for c in candidates if name_key(best_name(by_usn[c])) == key and key]
        if not same and candidates == [fixed]:
            same = [c for c in candidates if names_compatible(best_name(by_usn[u]), best_name(by_usn[c]))]
        if len(same) == 1:
            alias[u] = same[0]      # same name, program and number: a typing mistake
            settled["USN typing mistakes merged into the right student"] += 1
    for u, target in alias.items():
        for o in by_usn.pop(u):
            o["usn"] = target
            by_usn[target].append(o)
        parsed.pop(u, None)
    for u in by_usn:
        if u not in proper and parsed[u][0] is None:
            review.append(("usn_unusual", u, None, "USN %s does not follow either USN format; program could not be worked out." % u))

    # ---- 1b. rows filed under someone else's USN ---------------------------
    IDENTITY = ("graduation", "admission", "master_2027", "alumni_ids")

    def anchor_name(u):         # the student's name by the files that define who a USN is
        return best_name([o for o in by_usn[u] if o["kind"] in IDENTITY]) or best_name(by_usn[u])

    def other_person(a, b):     # two names that cannot be the same person
        ka, kb = name_key(a), name_key(b)
        return bool(ka and kb) and not names_compatible(a, b) and difflib.SequenceMatcher(None, ka, kb).ratio() < 0.6

    def row_contacts(o):
        got = set()
        for v in o["values"].get("phone", []):
            got.update(clean_phones(v))
        for v in o["values"].get("email", []):
            got.update(e for _, e in clean_emails(v))
        return got

    # A row whose name is someone else's, and whose phone or email is that someone's too,
    # belongs to that student: the USN on the row was typed wrongly.
    owner = defaultdict(set)
    for u in by_usn:
        owner[name_key(anchor_name(u))].add(u)
    all_contacts = {u: set().union(*[row_contacts(o) for o in rows]) for u, rows in by_usn.items()}
    moves = []
    for u in list(by_usn):
        anchor = anchor_name(u)
        for o in by_usn[u]:
            if not o["name_text"] or not other_person(o["name_text"], anchor):
                continue
            mine = row_contacts(o)
            targets = [v for v in owner.get(name_key(o["name_text"]), ()) if v != u and mine & all_contacts[v]]
            if len(targets) == 1:
                moves.append((o, u, targets[0]))
    for o, u, v in moves:
        by_usn[u].remove(o)
        o["usn"] = v
        by_usn[v].append(o)
        settled["rows filed under the wrong USN, moved to the student they are about"] += 1

    # One number written against two different people on the same sheet: the second person
    # becomes a separate student ("<number>-2"), because their real USN is not in any file.
    extra_note = {}
    for u in list(by_usn):
        per_sheet = defaultdict(list)
        for o in by_usn[u]:
            if o["name_text"]:
                per_sheet[(o["file"], o["sheet"])].append(o)
        anchor = anchor_name(u)
        for (f, sh), rows in per_sheet.items():
            strangers = [o for o in rows if other_person(o["name_text"], anchor)]
            if not strangers or len(strangers) == len(rows):
                continue
            for n, key in enumerate(dict.fromkeys(name_key(o["name_text"]) for o in strangers), start=2):
                new = "%s-%d" % (u, n)
                for o in [o for o in strangers if name_key(o["name_text"]) == key]:
                    by_usn[u].remove(o)
                    o["usn"] = new
                    by_usn[new].append(o)
                parsed[new] = parsed[u]
                extra_note[new] = ("%s gives the number %s to two students; this student's own USN is not in any file."
                                   % (f, u))
                extra_note[u] = "%s gives this number to a second student as well (kept as %s)." % (f, new)
                settled["one number given to two students on one sheet: second student kept separately"] += 1

    # ---- 2. match rows that have no USN -----------------------------------
    email_index = defaultdict(set)
    for usn, obs_list in by_usn.items():
        for o in obs_list:
            for v in o["values"].get("email", []):
                for _, e in clean_emails(v):
                    email_index[e].add(usn)
    name_index = defaultdict(set)
    for usn, obs_list in by_usn.items():
        for o in obs_list:
            k = name_key(o["name_text"])
            if k:
                name_index[k].add(usn)
    usn_keys = {usn: {name_key(o["name_text"]) for o in obs_list if o["name_text"]} for usn, obs_list in by_usn.items()}

    def hint_pool(o):
        """Students a no-USN row could plausibly be, from the sheet it sits on."""
        text = (o["file"] + " " + o["sheet"] + " " + s(first(o, "program")) + " " + s(first(o, "origin"))).lower()
        batch = o["extra"] if o["kind"] == "passout" else to_year(first(o, "batch_year"))
        if o["file"] == "Data.xlsx" and o["sheet"] == "2023":
            batch = 2023
        if o["file"] == "Data.xlsx" and o["sheet"] in ("2024", "2025"):
            batch = int(o["sheet"])
        if batch == 2023 or (re.search(r"m\.?\s?des", text) and batch == 2024):
            year = batch - 2
            return {u for u in by_usn if parsed[u][1] == "MDE" and parsed[u][2] == year}
        course = s(first(o, "program")).strip().lower()
        if batch == 2025 and (re.search(r"\bsoe\b", text) or course in ("ma", "ba")):
            return {u for u in by_usn if parsed[u][1] in ("MAE", "BAE")}
        return None

    match_stats = Counter()
    unmatched = []
    for o in observations:
        if o["usn"]:
            continue
        found, how = None, None
        emails = {e for v in o["values"].get("email", []) for _, e in clean_emails(v)}
        hits = set().union(*[email_index[e] for e in emails]) if emails else set()
        if len(hits) == 1:
            found, how = next(iter(hits)), "email"
        key = name_key(o["name_text"])
        pool = hint_pool(o)
        if not found and key:
            cands = name_index.get(key, set())
            if pool is not None:
                cands = cands & pool
            if len(cands) == 1:
                found, how = next(iter(cands)), "name"
        if not found and key and pool is not None:
            cands = [u for u in pool if names_compatible(o["name_text"], best_name(by_usn[u]))]
            if len(cands) == 1:
                found, how = cands[0], "similar name"   # the only student in that program whose name contains it
                settled["rows without a USN matched by name inside their own program"] += 1
        if not found and key:
            search = pool if pool is not None else set(by_usn)
            scored = []
            for u in search:
                best = max((difflib.SequenceMatcher(None, key, k).ratio() for k in usn_keys[u]), default=0)
                scored.append((best, u))
            scored.sort(reverse=True)
            if scored:
                top = scored[0]
                second = scored[1][0] if len(scored) > 1 else 0
                need = 0.80 if pool is not None else 0.93
                if top[0] >= need and top[0] - second >= 0.05:
                    found, how = top[1], "similar name"
                    if pool is not None:        # clearly the closest name inside one small program
                        settled["rows without a USN matched by name inside their own program"] += 1
                    else:                       # matched against the whole university: a person should look
                        review.append(("name_match_to_check", found, o["raw_index"],
                                       "Row has no USN. Matched \"%s\" to %s (\"%s\") because the names are similar (%d%%)."
                                       % (o["name_text"], found, best_name(by_usn[found]), round(top[0] * 100))))
        if found:
            o["usn"] = found
            o["matched_by"] = how
            by_usn[found].append(o)
            match_stats[how] += 1
        else:
            unmatched.append(o)
            if re.search(r"\btest\b", o["name_text"], re.I):
                settled["test rows left out"] += 1
            else:
                review.append(("unmatched_row", None, o["raw_index"],
                               "No USN and no confident match for \"%s\" (%s / %s, row %d). Not attached to any student."
                               % (o["name_text"], o["file"], o["sheet"], o["row"])))

    # One enrolment written under two numbers: an odd-looking USN whose name, program, joining
    # year and phone or personal email are the same as a properly written one is that student.
    def personal_contacts(usn):
        got = set()
        for o in by_usn[usn]:
            for v in o["values"].get("phone", []):
                got.update(clean_phones(v))
            for v in o["values"].get("email", []):
                got.update(e for kind, e in clean_emails(v) if kind == "personal_email")
        return got

    for u in [u for u in by_usn if u not in proper]:
        key = name_key(best_name(by_usn[u]))
        code, year = parsed[u][1], parsed[u][2]
        mine = personal_contacts(u)
        if not (key and code and year and mine):
            continue
        twins = [c for c in name_index.get(key, ()) if c in proper and c in by_usn
                 and parsed[c][1] == code and parsed[c][2] == year and mine & personal_contacts(c)]
        if len(twins) == 1:
            for o in by_usn.pop(u):
                o["usn"] = twins[0]
                by_usn[twins[0]].append(o)
            parsed.pop(u, None)
            settled["odd USNs merged into the same student's proper USN"] += 1

    # ---- 3. build each student --------------------------------------------
    students, contacts, graduations, linkedin, employment = [], [], [], [], []
    li_rows = {}        # usn -> {effort: LinkedIn row}; written out after step 4b
    contact_seen = {}   # usn -> {(type, value): (rank, file, sheet, year)}; written out after step 4a
    contact_from = {}   # usn -> {(type, value): source families that give it}
    gender_unsettled = []
    stats = Counter()

    def pick(obs_list, field, rank, convert=None):
        for o in sorted(obs_list, key=lambda o: rank.get(o["kind"], 99)):
            for v in o["values"].get(field, []):
                if blank(v):
                    continue
                out = convert(v) if convert else s(v)
                if out:
                    return out
        return None

    for usn in sorted(by_usn):
        obs_list = by_usn[usn]
        level, code, adm_year, _ = parsed.get(usn, (None, None, None, None))
        program_key = (level, code) if (level, code) in PROGRAMS else None

        full_name, note = clean_name(best_name(obs_list))
        variants = [clean_name(o["name_text"])[0] for o in obs_list if o["name_text"]]
        full_name = better_spaced(full_name, variants)
        for o in obs_list:
            _, n = clean_name(o["name_text"])
            if n and not note:
                note = n
        # a clearly different name for the same USN in other files (a change of name)
        mine = {w for w in name_key(full_name).split() if len(w) >= 4}
        others = Counter(v for v in variants if other_person(v, full_name)
                         and not mine & {w for w in name_key(v).split() if len(w) >= 4})
        if others:
            also = "Also written as %s" % ", ".join("%s (in %d rows of other files)" % kv for kv in others.most_common())
            note = "%s; %s" % (note, also) if note else also
        if usn in extra_note:
            note = "%s; %s" % (note, extra_note[usn]) if note else extra_note[usn]
        if not full_name:
            full_name = usn
            review.append(("no_name", usn, None, "No name found for %s in any file." % usn))

        def name_part(field):
            v = pick(obs_list, field, DETAIL_RANK)
            return (clean_name(v)[0] or None) if v else None

        spec_rank = dict(DETAIL_RANK)
        spec_rank["combined"] = 99         # the Combined file's course columns are unreliable
        specialization = None
        for o in sorted(obs_list, key=lambda o: spec_rank[o["kind"]] if o["kind"] in spec_rank else 99):
            if o["kind"] == "combined":
                continue
            v = first(o, "specialization")
            if v and clean_wording(v):
                specialization = clean_wording(v)
                break

        in_2027 = any(o["kind"] == "master_2027" for o in obs_list)
        completion = pick([o for o in obs_list if o["kind"] in ("master_2027", "passout")],
                          "completion_year", DETAIL_RANK, to_year)
        if in_2027 and not completion:
            completion = 2027

        # ---- graduations
        grads = {}
        for o in obs_list:
            if o["kind"] not in ("graduation", "alumni_ids"):
                continue
            year = o["extra"]
            g = grads.setdefault(year, {"degree": None, "major": None, "minor": None, "cgpa": None,
                                        "credits": None, "rank_award": None, "early_exit": 0,
                                        "file": o["file"], "sheet": o["sheet"], "detail": False})
            if o["kind"] != "graduation":
                continue
            if not g["detail"]:
                g["file"], g["sheet"], g["detail"] = o["file"], o["sheet"], True
            degree = first(o, "program") or o["degree_title"]
            if degree and not g["degree"]:
                g["degree"] = s(degree)
            major = first(o, "specialization")
            if major and clean_wording(major) and not g["major"]:
                g["major"] = clean_wording(major)
            minor = first(o, "minor")
            if minor and clean_wording(minor, minor=True) and not g["minor"]:
                g["minor"] = clean_wording(minor, minor=True)
            cg = to_float(first(o, "cgpa")) if first(o, "cgpa") is not None else None
            if cg is not None and 0 < cg <= 10 and g["cgpa"] is None:
                g["cgpa"] = round(cg, 2)
            cr = to_float(first(o, "credits")) if first(o, "credits") is not None else None
            if cr is not None and g["credits"] is None:
                g["credits"] = cr
            bits = []
            rank = first(o, "rank")
            if rank is not None and not re.search(r"serial|hologram|^rv\d", s(rank), re.I):
                bits.append("Rank %s" % s(rank) if re.fullmatch(r"\d+", s(rank)) else s(rank))
            award = first(o, "award")
            if award is not None and not re.search(r"serial|hologram|^rv\d|^award", s(award), re.I):
                bits.append(s(award))
            if bits and not g["rank_award"]:
                g["rank_award"] = clean_rank(", ".join(dict.fromkeys(bits)))
            if "exit" in o["sheet"].lower():
                g["early_exit"] = 1
        for year, g in sorted(grads.items()):
            if not g["degree"] and program_key:
                g["degree"] = PROGRAMS[program_key][0]
            graduations.append((usn, year, g["degree"], g["major"], g["minor"], g["cgpa"], g["credits"],
                                g["rank_award"], g["early_exit"], g["file"], g["sheet"]))

        # A degree that was awarded wins over still being on the 2027 list
        # (these are students who left early with a three-year degree).
        status = "graduated" if grads else ("current" if in_2027 else "unknown")
        if grads and in_2027:
            settled["on a graduation list and the 2027 list: kept as graduated"] += 1

        gender, split = pick_gender(obs_list)
        if split:
            gender_unsettled.append(usn)
        students.append({
            "usn": usn, "full_name": full_name, "first_name": name_part("first_name"),
            "middle_name": name_part("middle_name"), "last_name": name_part("last_name"), "name_note": note,
            "gender": gender,
            "date_of_birth": pick(obs_list, "dob", DETAIL_RANK, clean_date),
            "program_key": program_key, "specialization": specialization,
            "previous_degree": pick(obs_list, "previous_degree", DETAIL_RANK),
            "admission_year": adm_year, "expected_completion_year": completion, "status": status,
        })

        # ---- contacts
        seen = {}
        sources = defaultdict(set)
        for o in obs_list:
            for v in o["values"].get("phone", []):
                if blank(v):
                    continue
                got = clean_phones(v)
                if not got:
                    stats["phone values that are not a usable number"] += 1
                for p in got:
                    sources[("phone", p)].add(SOURCE_FAMILY.get(o["kind"], o["kind"]))
                    r = PHONE_RANK.get(o["kind"], 9)
                    if ("phone", p) not in seen or r < seen[("phone", p)][0]:
                        seen[("phone", p)] = (r, o["file"], o["sheet"], 0)
            for v in o["values"].get("email", []):
                if blank(v):
                    continue
                got = clean_emails(v)
                if not got:
                    stats["email values that are not a usable address"] += 1
                for kind, e in got:
                    sources[(kind, e)].add(SOURCE_FAMILY.get(o["kind"], o["kind"]))
                    r = EMAIL_RANK.get(o["kind"], 9)
                    year = o["extra"] if o["kind"] == "alumni_ids" else 0
                    if (kind, e) not in seen or r < seen[(kind, e)][0]:
                        seen[(kind, e)] = (r, o["file"], o["sheet"], year)
        contact_seen[usn] = seen
        contact_from[usn] = sources

        # ---- LinkedIn
        order = {"verified": 0, "unverified": 1, "review": 2, "not_found": 3}
        rows = {}

        def offer(effort, status_, url, **more):
            cur = rows.get(effort)
            cand = dict(status=status_, url=url or None, **more)
            if cur is None or order[status_] < order[cur["status"]]:
                rows[effort] = cand

        for o in obs_list:
            if o["kind"] == "passout":
                st1, st2 = s(first(o, "li_status")).lower(), s(first(o, "li_status2")).lower()
                u1, u2 = s(first(o, "li_url")), s(first(o, "li_url2"))
                if st1.startswith("verified") and u1:
                    offer("batch_search", "verified", u1, search_pass=1, file=o["file"], sheet=o["sheet"])
                elif st2 == "found_verified" and u2:
                    offer("batch_search", "verified", u2, search_pass=2, file=o["file"], sheet=o["sheet"])
                elif st2 == "found_unverified" and u2:
                    offer("batch_search", "unverified", u2, search_pass=2, file=o["file"], sheet=o["sheet"])
                elif st1 or st2:
                    offer("batch_search", "not_found", None, search_pass=2 if st2 else 1, file=o["file"], sheet=o["sheet"])
            elif o["kind"] == "dashboard":
                st = s(first(o, "li_status")).lower()
                mapped = {"matched": "verified", "review": "review", "not_found": "not_found"}.get(st)
                if mapped:
                    offer("dashboard", mapped, s(first(o, "li_url")) if mapped == "verified" else None,
                          education_line=s(first(o, "education_line")) or None, note=s(first(o, "note")) or None,
                          file=o["file"], sheet=o["sheet"])
            elif o["kind"] == "data_xlsx" and first(o, "li_url") and "linkedin.com" in s(first(o, "li_url")).lower():
                offer("manual_list", "unverified", s(first(o, "li_url")), file=o["file"], sheet=o["sheet"])
        combined = [o for o in obs_list if o["kind"] == "combined"]
        if combined:
            if "batch_search" not in rows:
                c = combined[0]
                st = s(first(c, "li_status")).lower()
                offer("batch_search", "verified" if st.startswith("verified") and first(c, "li_url") else "not_found",
                      s(first(c, "li_url")) if st.startswith("verified") else None,
                      search_pass=1, file=c["file"], sheet=c["sheet"])
            b = rows["batch_search"]
            scored = sorted(combined, key=lambda c: -(to_float(first(c, "match_score")) or 0))
            for c in scored:
                if first(c, "evidence") and not b.get("evidence"):
                    b["evidence"] = s(first(c, "evidence"))
                sc = to_float(first(c, "match_score")) if first(c, "match_score") is not None else None
                if sc and not b.get("match_score"):
                    b["match_score"] = sc
                if first(c, "spot_note") and not b.get("flag"):
                    b["flag"] = s(first(c, "spot_note"))
            # The search was unsure about this link (usually: several possible profiles).
            # The link is always kept. It stays "verified" only when something backs it up.
            if b.get("flag"):
                d = rows.get("dashboard")
                if not (b["url"] and b["status"] == "verified"):
                    b["note"] = "The search was unsure about this result (%s)." % b["flag"]
                elif d and d["url"] and linkedin_slug(d["url"]) == linkedin_slug(b["url"]):
                    b["note"] = ("The search was unsure (%s); the dashboard search found the same profile, "
                                 "so it is kept as verified." % b["flag"])
                    settled["unsure LinkedIn links kept as verified (both searches agree)"] += 1
                elif profile_names_rvu(b.get("evidence")) and slug_fits_name(b["url"], full_name):
                    b["note"] = ("The search was unsure (%s); the profile names RV University and the name fits, "
                                 "so it is kept as verified." % b["flag"])
                    settled["unsure LinkedIn links kept as verified (profile names RV University)"] += 1
                else:
                    b["status"] = "unverified"
                    b["note"] = ("The search was unsure (%s) and nothing else confirms this profile, "
                                 "so the link is kept as not verified." % b["flag"])
                    settled["unsure LinkedIn links kept, marked not verified"] += 1
        if rows:
            li_rows[usn] = rows

        # ---- employment
        seen_jobs = set()
        for o in obs_list:
            company = first(o, "company")
            employer = first(o, "employer")
            if o["kind"] == "dashboard" and employer:
                kind, name = "linkedin", s(employer)
            elif o["kind"] == "passout" and company:
                kind, name = "placement", s(company)
            elif o["kind"] == "data_xlsx" and company:
                kind, name = "manual_list", s(company)
            else:
                continue
            if (kind, name.lower()) in seen_jobs:
                continue
            seen_jobs.add((kind, name.lower()))

            def val(f):
                v = first(o, f)
                return s(v) if v is not None else None
            stipend = val("internship_stipend")
            if stipend and re.fullmatch(r"\d+\s*[kK]", stipend):
                stipend = re.sub(r"\s*[kK]", "K", stipend)
            offer = val("offer_status")
            offer = {"yet to receive": "Yet to receive", "recieved": "Received"}.get((offer or "").lower(), offer)
            employment.append((usn, kind, name, val("role"), val("workplace"), val("job_type"),
                               val("internship_duration"), stipend, val("salary"), offer, o["file"], o["sheet"]))

    # ---- 3b. things that need the whole list --------------------------------
    # One spelling for wording that differs only in capitals.
    wording = same_wording([st["specialization"] for st in students] + [g[3] for g in graduations])
    for st in students:
        st["specialization"] = wording.get(st["specialization"], st["specialization"])
    minor_wording = same_wording([g[4] for g in graduations])
    graduations = [g[:3] + (wording.get(g[3], g[3]), minor_wording.get(g[4], g[4])) + g[5:] for g in graduations]
    company_wording = same_wording([e[2] for e in employment])
    employment = [e[:2] + (company_wording.get(e[2], e[2]),) + e[3:] for e in employment]

    # A batch that no list covers yet is still studying. A student is "unknown" when they are on
    # neither a graduation list nor the list of those finishing next; when (almost) nobody of a
    # recent batch is on either, the batch simply has not reached those lists.
    latest_graduation = max([g[1] for g in graduations] or [0])
    batches = defaultdict(list)
    for st in students:
        if st["program_key"] and st["admission_year"]:
            batches[(st["program_key"], st["admission_year"])].append(st)
    for (program, year), group in batches.items():
        unknown = [st for st in group if st["status"] == "unknown"]
        if year >= latest_graduation - 3 and len(unknown) >= 5 and len(group) - len(unknown) <= 0.10 * len(group):
            for st in unknown:
                st["status"] = "current"
            settled["students of a batch no list covers yet: marked as current"] += len(unknown)

    # ---- 4. people who may have two USNs -----------------------------------
    same_as = {}        # usn -> another usn of the same person (same name and same phone or email)

    def person(usn):
        while usn in same_as:
            usn = same_as[usn]
        return usn

    by_key = defaultdict(list)
    for st in students:
        k = name_key(st["full_name"])
        if len(k.split()) >= 2:
            by_key[k].append(st)
    personal = defaultdict(set)
    for usn, seen in contact_seen.items():
        for kind, value in seen:
            if kind in ("phone", "personal_email"):
                personal[usn].add(value)
    for k, group in by_key.items():
        for i in range(len(group)):
            for j in range(i + 1, len(group)):
                a, b = group[i], group[j]
                shared = personal[a["usn"]] & personal[b["usn"]]
                la = a["program_key"][0] if a["program_key"] else None
                lb = b["program_key"][0] if b["program_key"] else None
                ug, pg = (a, b) if la == "UG" else (b, a)
                later = (la != lb and "UG" in (la, lb) and ug["admission_year"] and pg["admission_year"]
                         and pg["admission_year"] >= ug["admission_year"] + 3)
                # Two enrolments stay two records; a note on each points to the other.
                if shared:
                    pa, pb = person(a["usn"]), person(b["usn"])
                    if pa != pb:
                        same_as[max(pa, pb)] = min(pa, pb)
                    text = "Same person as %s (%s): same name and the same phone or email."
                    settled["same person enrolled twice: both records kept, noted on each"] += 1
                elif later and not (a["date_of_birth"] and b["date_of_birth"] and a["date_of_birth"] != b["date_of_birth"]):
                    text = "May also be %s (%s): same name, a bachelor's and then a later degree."
                    settled["same name on a bachelor's and a later degree: both records kept, noted on each"] += 1
                else:
                    continue
                for one, other in ((a, b), (b, a)):
                    degree = PROGRAMS[other["program_key"]][0] if other["program_key"] else "program not known"
                    note = text % (other["usn"], degree)
                    one["name_note"] = "%s; %s" % (one["name_note"], note) if one["name_note"] else note

    # ---- 4a. a phone or email that is someone else's ------------------------
    # The same phone or email on two different people is sometimes real (family), and sometimes
    # a row that slipped in a spreadsheet. It is taken off a student only when a single file
    # gives it to them while it is the other student's by the admission data or by two or more
    # separate files. Family (a shared name word, and no other number to fall back on) keeps it.
    name_of = {st["usn"]: st["full_name"] for st in students}
    held = defaultdict(dict)
    for usn, sources in contact_from.items():
        for key, families in sources.items():
            if key in contact_seen[usn]:
                held[key][usn] = families
    for key, by_student in held.items():
        if len({person(u) for u in by_student}) < 2:
            continue
        strong = [u for u, fam in by_student.items() if "admission" in fam or len(fam) >= 2]
        for u, fam in by_student.items():
            if "admission" in fam or len(fam) != 1:
                continue
            owners = [a for a in strong if person(a) != person(u)]
            if not owners:
                continue
            fallback = any(k[0] == key[0] and k != key for k in contact_seen[u])
            related = any(set(name_key(name_of[u]).split()) & set(name_key(name_of[a]).split()) for a in owners)
            if related and not fallback:
                continue
            del contact_seen[u][key]
            settled["phones / emails taken off a student because they are another student's"] += 1

    def usable_mobile(p):
        return re.fullmatch(r"[6-9]\d{9}", p) is not None

    for usn in sorted(contact_seen):
        seen = contact_seen[usn]
        best = {}
        for (kind, value), (r, f, sh, year) in seen.items():
            if kind == "alumni_email":
                score = (-year, r)
            elif kind == "phone":
                score = (0 if usable_mobile(value) else 1, r)      # a proper mobile number first
            else:
                score = (r,)
            if kind not in best or score < best[kind][0]:
                best[kind] = (score, value)
        for (kind, value), (r, f, sh, year) in sorted(seen.items()):
            contacts.append((usn, kind, value, 1 if best[kind][1] == value else 0, f, sh))

    # ---- 4b. one LinkedIn profile saved for several students -----------------
    # A profile belongs to one person. Where a search saved the same address for several
    # students, it stays only on the student whose name fits the name in the address:
    #   one person fits        -> that student keeps it, it is taken off the others
    #   nobody fits            -> taken off all of them
    #   several people fit     -> it goes to the one whose name is exactly the name in the address
    #                             (when no other student's name contains every word of it), or else
    #                             to the one for whom both searches found this same profile;
    #                             if neither singles anyone out, they all keep it as "not verified"
    # A link that is taken off is not lost: it stays in the row's note and in source_rows.
    name_of = {st["usn"]: st["full_name"] for st in students}
    holders = defaultdict(set)
    for usn, rows in li_rows.items():
        for r in rows.values():
            if r["url"]:
                holders[linkedin_slug(r["url"])].add(usn)

    def add_note(r, text):
        r["note"] = "%s %s" % (r["note"], text) if r.get("note") else text

    for slug, usns in sorted(holders.items()):
        if len({person(u) for u in usns}) < 2:
            continue
        address = "https://www.linkedin.com/in/" + slug
        fits = {u for u in usns if slug_fits_name(address, name_of[u])}
        if len({person(u) for u in fits}) > 1:
            written = slug_words(address)
            exact = {u for u in fits if same_letters(written, name_of[u])}
            whole = {u for u in fits if set(written.split()) <= set(name_key(name_of[u]).split())}
            both = {u for u in fits if all(
                e in li_rows[u] and li_rows[u][e]["url"] and linkedin_slug(li_rows[u][e]["url"]) == slug
                for e in ("batch_search", "dashboard"))}
            winner = None
            if len({person(u) for u in exact}) == 1 and not {person(u) for u in whole} - {person(u) for u in exact}:
                winner = {person(u) for u in exact}
            elif len({person(u) for u in both}) == 1:
                winner = {person(u) for u in both}
            if winner:
                fits = {u for u in fits if person(u) in winner}
        unsure = len({person(u) for u in fits}) > 1
        settled["LinkedIn profiles that were saved for several students"] += 1
        for u in sorted(usns):
            for r in li_rows[u].values():
                if not r["url"] or linkedin_slug(r["url"]) != slug:
                    continue
                if u not in fits:
                    add_note(r, "Link taken off: %s was saved for %d students and the name in it does not fit this one."
                             % (r["url"], len(usns)))
                    r["url"], r["status"] = None, "not_found"
                    settled["   links taken off a student they do not belong to"] += 1
                elif unsure:
                    if r["status"] == "verified":
                        r["status"] = "unverified"
                    add_note(r, "This profile was saved for %d students and the name fits more than one of them, "
                                "so it is kept as not verified." % len(usns))
                    settled["   links kept as not verified (the name fits more than one student)"] += 1
                else:
                    settled["   links kept on the student whose name fits"] += 1

    # ---- 4c. a "verified" link whose address carries a different name --------
    # The batch search marked some profiles verified although the name in the address is not
    # the student's (often a lecturer or a namesake). Unless the dashboard search found the very
    # same profile, such a link is kept but shown as not verified.
    for usn in sorted(li_rows):
        b, d = li_rows[usn].get("batch_search"), li_rows[usn].get("dashboard")
        if not b or not b["url"] or b["status"] != "verified" or "linkedin.com/in/" not in b["url"].lower():
            continue
        if d and d["url"] and d["status"] == "verified" and linkedin_slug(d["url"]) == linkedin_slug(b["url"]):
            continue
        if slug_name_check(b["url"], name_of[usn]) == "differs":
            b["status"] = "unverified"
            add_note(b, "The name in this profile's address (%s) is not the student's name, "
                        "so the link is kept as not verified." % slug_words(b["url"]))
            settled["verified LinkedIn links whose address has a different name: marked not verified"] += 1

    order = {"verified": 0, "unverified": 1, "review": 2, "not_found": 3}
    effort_rank = {"batch_search": 0, "dashboard": 1, "manual_list": 2}
    for usn in sorted(li_rows):
        rows = li_rows[usn]
        with_url = [(order[r["status"]], effort_rank[e], e) for e, r in rows.items()
                    if r["url"] and r["status"] in ("verified", "unverified")]
        preferred = min(with_url)[2] if with_url else None
        b, d = rows.get("batch_search"), rows.get("dashboard")
        if b and d and b["status"] == "verified" and d["status"] == "verified" and b["url"] and d["url"] \
                and linkedin_slug(b["url"]) != linkedin_slug(d["url"]):
            # Both links are saved (one row each). The batch search link is the one shown in lists.
            settled["students with two different verified LinkedIn links: both kept"] += 1
        for effort, r in rows.items():
            linkedin.append((usn, effort, r["status"], r["url"], r.get("search_pass"), r.get("evidence"),
                             r.get("match_score"), r.get("education_line"), r.get("note"),
                             1 if effort == preferred else 0, r["file"], r["sheet"]))

    # ---- 5. write the database ---------------------------------------------
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    con = sqlite3.connect(DB_PATH, timeout=30)
    con.execute("PRAGMA foreign_keys = OFF")
    cur = con.cursor()
    cur.execute("BEGIN")
    for t in TABLES:
        cur.execute("DROP TABLE IF EXISTS %s" % t)
    with open(SCHEMA_PATH, encoding="utf-8") as f:
        for statement in f.read().split(";"):
            body = "\n".join(l for l in statement.splitlines() if not l.strip().startswith("--")).strip()
            if body:
                cur.execute(body)

    program_id = {}
    for (level, code), (name, school_code) in PROGRAMS.items():
        school = SCHOOLS.get(school_code) if school_code else (EXEC_SCHOOL if level == "Executive" else None)
        cur.execute("INSERT INTO programs (level, code, name, school, school_code) VALUES (?,?,?,?,?)",
                    (level, code, name, school, school_code))
        program_id[(level, code)] = cur.lastrowid

    student_id = {}
    for st in students:
        cur.execute(
            """INSERT INTO students (usn, full_name, first_name, middle_name, last_name, name_note, gender,
                   date_of_birth, program_id, specialization, previous_degree, admission_year,
                   expected_completion_year, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (st["usn"], st["full_name"], st["first_name"], st["middle_name"], st["last_name"], st["name_note"],
             st["gender"], st["date_of_birth"], program_id.get(st["program_key"]), st["specialization"],
             st["previous_degree"], st["admission_year"], st["expected_completion_year"], st["status"]))
        student_id[st["usn"]] = cur.lastrowid

    cur.executemany("INSERT INTO contacts (student_id, type, value, is_primary, source_file, source_sheet) VALUES (?,?,?,?,?,?)",
                    [(student_id[c[0]],) + c[1:] for c in contacts])
    cur.executemany(
        """INSERT INTO graduations (student_id, graduation_year, degree, major, minor, cgpa, credits, rank_award,
               early_exit, source_file, source_sheet) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
        [(student_id[g[0]],) + g[1:] for g in graduations])
    cur.executemany(
        """INSERT INTO linkedin_profiles (student_id, effort, status, url, search_pass, evidence, match_score,
               education_line, note, is_preferred, source_file, source_sheet) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
        [(student_id[l[0]],) + l[1:] for l in linkedin])
    cur.executemany(
        """INSERT INTO employment (student_id, kind, company, role, description, job_type, internship_duration,
               internship_stipend, salary, offer_status, source_file, source_sheet) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
        [(student_id[e[0]],) + e[1:] for e in employment])

    row_student = {}
    for o in observations:
        if o["usn"]:
            row_student[o["raw_index"]] = student_id.get(o["usn"])
    raw_id = {}
    for i, r in enumerate(raw_rows):
        cur.execute("INSERT INTO source_rows (file, sheet, row_number, student_id, data, source) VALUES (?,?,?,?,?,?)",
                    (r["file"], r["sheet"], r["row"], row_student.get(i), json.dumps(r["data"], ensure_ascii=False),
                     r["source"]))
        raw_id[i] = cur.lastrowid
    cur.executemany("INSERT INTO review_items (kind, student_id, source_row_id, detail) VALUES (?,?,?,?)",
                    [(k, student_id.get(u) if u else None, raw_id.get(ri) if ri is not None else None, d)
                     for (k, u, ri, d) in review])
    con.commit()
    con.execute("PRAGMA foreign_keys = ON")
    # ready-to-display copy that the list page reads
    with open(SUMMARY_PATH, encoding="utf-8") as f:
        con.executescript(f.read())
    con.commit()
    problems = con.execute("PRAGMA foreign_key_check").fetchall()

    # ---- 6. report -----------------------------------------------------------
    def count(sql):
        return con.execute(sql).fetchone()[0]

    print("\nFiles loaded: %d   skipped: %d" % (len(loaded_files), len(skipped_files)))
    for rel, why in skipped_files:
        print("   skipped  %-70s %s" % (rel, why))
    print("\nSpreadsheet rows read: %d" % len(raw_rows))
    print("   with a USN:                 %d" % sum(1 for o in observations if "matched_by" not in o and o["usn"]))
    for how, n in match_stats.items():
        print("   no USN, matched by %-8s %d" % (how + ":", n))
    print("   no USN, not matched:        %d" % len(unmatched))
    print("\nRows per table:")
    for t in ["programs", "students", "contacts", "graduations", "linkedin_profiles", "employment", "source_rows", "review_items", "student_summary"]:
        print("   %-18s %d" % (t, count("SELECT COUNT(*) FROM %s" % t)))
    print("\nStudents by status:", dict(con.execute("SELECT status, COUNT(*) FROM students GROUP BY status").fetchall()))
    print("Contacts by type:  ", dict(con.execute("SELECT type, COUNT(*) FROM contacts GROUP BY type").fetchall()))
    print("LinkedIn by status:", dict(con.execute("SELECT effort || ' / ' || status, COUNT(*) FROM linkedin_profiles GROUP BY 1").fetchall()))
    print("Employment by kind:", dict(con.execute("SELECT kind, COUNT(*) FROM employment GROUP BY kind").fetchall()))
    print("Left for a person: ", dict(con.execute("SELECT kind, COUNT(*) FROM review_items GROUP BY kind").fetchall()) or "nothing")
    print("Settled by the import itself:")
    for k, v in sorted(list(settled.items()) + list(READ_FIXES.items())):
        print("   %-80s %d" % (k, v))
    print("Could not be settled from the files:")
    print("   %-80s %d" % ("gender: the files disagree, left empty", len(gender_unsettled)))
    for k, v in stats.items():
        print("   %s: %d" % (k, v))
    print("Students with no program worked out:", count("SELECT COUNT(*) FROM students WHERE program_id IS NULL"))
    if problems:
        print("WARNING: %d broken links between tables" % len(problems))
    con.close()
    print("\nDone ->", DB_PATH)


if __name__ == "__main__":
    main()
