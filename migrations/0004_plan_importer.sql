-- ==============================================================================
-- XENON — CLOUDFLARE D1 MIGRATION 0004: WEEKLY PLAN IMPORTER & ASSIGNED REVIEWER
-- ==============================================================================

ALTER TABLE tasks ADD COLUMN import_week_id TEXT;
ALTER TABLE tasks ADD COLUMN import_task_key TEXT;
ALTER TABLE tasks ADD COLUMN reviewer_id INTEGER;
ALTER TABLE tasks ADD COLUMN acceptance_json TEXT;
ALTER TABLE tasks ADD COLUMN baseline_json TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_import_key
  ON tasks(import_week_id, import_task_key)
  WHERE import_week_id IS NOT NULL AND import_task_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS task_review_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  reviewer_id INTEGER NOT NULL,
  submission_version INTEGER NOT NULL,
  artifact_url TEXT,
  decision TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL
);
