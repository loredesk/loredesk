-- Loredesk PostgreSQL schema v0.6: task start_date and project schedule index.
-- Never edit a migration after release; add a new numbered file instead.

ALTER TABLE tasks ADD COLUMN start_date TEXT COLLATE "C";
CREATE INDEX IF NOT EXISTS tasks_project_schedule ON tasks(project_id, start_date, due_at);
