-- Loredesk PostgreSQL schema: task dependency DAG for the ready queue (build plan T2.6).
-- Never edit a migration after release; add a new numbered file instead.
-- Cycles are rejected on insert by ChangeService; tasks.ready is maintained
-- in the same transaction.

CREATE TABLE task_deps (
  task_id     TEXT COLLATE "C" NOT NULL REFERENCES tasks(concept_id) ON DELETE CASCADE,
  depends_on  TEXT COLLATE "C" NOT NULL REFERENCES tasks(concept_id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on)
);
CREATE INDEX deps_reverse ON task_deps(depends_on);
