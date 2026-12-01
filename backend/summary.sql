-- Rebuilds student_summary: one ready-to-display row per student, so the
-- list page needs a single simple query. Run after any change to the data
-- (the import script and the backend both do this automatically).

DELETE FROM student_summary;

INSERT INTO student_summary (
  student_id, usn, full_name, status, gender, admission_year, graduation_year, early_exit, cgpa,
  program_id, program, level, school_code, specialization, phone, email,
  linkedin_url, linkedin_status, company, review_count, search_text
)
SELECT
  s.id, s.usn, s.full_name, s.status, s.gender, s.admission_year,
  (SELECT MAX(g.graduation_year) FROM graduations g WHERE g.student_id = s.id),
  COALESCE((SELECT MAX(g.early_exit) FROM graduations g WHERE g.student_id = s.id), 0),
  (SELECT g.cgpa FROM graduations g WHERE g.student_id = s.id AND g.cgpa IS NOT NULL
     ORDER BY g.graduation_year DESC LIMIT 1),
  s.program_id, p.name, p.level, p.school_code, s.specialization,
  (SELECT c.value FROM contacts c WHERE c.student_id = s.id AND c.type = 'phone' AND c.is_primary = 1),
  COALESCE(
    (SELECT c.value FROM contacts c WHERE c.student_id = s.id AND c.type = 'personal_email' AND c.is_primary = 1),
    (SELECT c.value FROM contacts c WHERE c.student_id = s.id AND c.type = 'alumni_email' AND c.is_primary = 1),
    (SELECT c.value FROM contacts c WHERE c.student_id = s.id AND c.type = 'college_email' AND c.is_primary = 1)
  ),
  (SELECT l.url FROM linkedin_profiles l WHERE l.student_id = s.id AND l.is_preferred = 1),
  CASE
    WHEN EXISTS (SELECT 1 FROM linkedin_profiles l WHERE l.student_id = s.id AND l.is_preferred = 1)
      THEN (SELECT l.status FROM linkedin_profiles l WHERE l.student_id = s.id AND l.is_preferred = 1)
    WHEN EXISTS (SELECT 1 FROM linkedin_profiles l WHERE l.student_id = s.id AND l.status = 'review') THEN 'review'
    WHEN EXISTS (SELECT 1 FROM linkedin_profiles l WHERE l.student_id = s.id) THEN 'not_found'
    ELSE 'not_searched'
  END,
  (SELECT e.company FROM employment e WHERE e.student_id = s.id ORDER BY e.id LIMIT 1),
  (SELECT COUNT(*) FROM review_items r WHERE r.student_id = s.id AND r.resolved = 0),
  lower(
    s.full_name || ' ' || s.usn || ' ' || COALESCE(p.name, '') || ' ' || COALESCE(s.specialization, '') || ' ' ||
    COALESCE((SELECT group_concat(c.value, ' ') FROM contacts c WHERE c.student_id = s.id), '') || ' ' ||
    COALESCE((SELECT group_concat(e.company, ' ') FROM employment e WHERE e.student_id = s.id), '')
  )
FROM students s
LEFT JOIN programs p ON p.id = s.program_id;
