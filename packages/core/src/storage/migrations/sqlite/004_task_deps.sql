-- Task dependency DAG for the ready queue (build plan T2.6).
-- Cycles are rejected on insert by ChangeService; tasks.ready is maintained
-- in the same transaction.

CREATE TABLE task_deps (
  task_id     TEXT NOT NULL REFERENCES tasks(concept_id) ON DELETE CASCADE,
  depends_on  TEXT NOT NULL REFERENCES tasks(concept_id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on)
);
CREATE INDEX deps_reverse ON task_deps(depends_on);
