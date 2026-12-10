-- Apply once before using course/section task assignments.
-- Existing users remain unassigned until updated in Admin > User Management.
ALTER TABLE users
  ADD COLUMN course VARCHAR(10) NULL,
  ADD COLUMN section TINYINT UNSIGNED NULL,
  ADD INDEX idx_users_course_section (course, section);
