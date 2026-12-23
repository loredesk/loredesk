-- Loredesk schema v0.7: explicit task sort_order for manual ordering of epics and tasks.
-- Never edit a migration after release; add a new numbered file instead.

ALTER TABLE tasks ADD COLUMN sort_order INTEGER;
CREATE INDEX IF NOT EXISTS tasks_sort_order ON tasks(project_id, sort_order);
