-- ==============================================================================
-- XENON — CLOUDFLARE D1 MIGRATION 0002: 2-PEER SPRINT DELIVERABLE VERIFIER
-- ==============================================================================

ALTER TABLE access_tickets ADD COLUMN task_id INTEGER;
ALTER TABLE access_tickets ADD COLUMN required_approvals INTEGER NOT NULL DEFAULT 2;

CREATE TABLE IF NOT EXISTS ticket_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  reviewer_id INTEGER NOT NULL,
  decision TEXT NOT NULL,
  feedback TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(ticket_id, reviewer_id)
);
