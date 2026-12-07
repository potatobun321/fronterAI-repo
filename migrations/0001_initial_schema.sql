-- ==============================================================================
-- XENON — CLOUDFLARE D1 MIGRATION 0001: INITIAL SCHEMA
-- ==============================================================================

CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  github_numeric_id INTEGER,
  handle TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  team_track TEXT NOT NULL,
  email TEXT,
  google_sub TEXT,
  is_host INTEGER DEFAULT 0,
  is_allowed INTEGER DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_members_google_sub ON members (google_sub) WHERE google_sub IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_members_email ON members (email) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  track TEXT NOT NULL,
  assignee_id INTEGER,
  status TEXT NOT NULL DEFAULT 'TODO',
  deadline TEXT,
  deliverable_url TEXT,
  deliverable_notes TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (assignee_id) REFERENCES members (id)
);

CREATE TABLE IF NOT EXISTS meeting_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slot_code TEXT NOT NULL UNIQUE,
  slot_name TEXT NOT NULL,
  raw_url TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS calendar_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  event_type TEXT NOT NULL,
  event_date TEXT NOT NULL,
  time_label TEXT NOT NULL,
  target_audience TEXT NOT NULL DEFAULT 'ALL',
  assignee_id INTEGER,
  meeting_slot_id INTEGER,
  meeting_link TEXT,
  is_live INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER NOT NULL,
  FOREIGN KEY (assignee_id) REFERENCES members (id),
  FOREIGN KEY (meeting_slot_id) REFERENCES meeting_slots (id),
  FOREIGN KEY (created_by) REFERENCES members (id)
);

CREATE TABLE IF NOT EXISTS voting_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  session_type TEXT NOT NULL DEFAULT 'PERFORMANCE',
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  total_eligible INTEGER DEFAULT 8,
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  target_member_id INTEGER,
  FOREIGN KEY (target_member_id) REFERENCES members (id)
);

CREATE TABLE IF NOT EXISTS voting_options (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  candidate_member_id INTEGER,
  label TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES voting_sessions (id),
  FOREIGN KEY (candidate_member_id) REFERENCES members (id)
);

CREATE TABLE IF NOT EXISTS voting_eligibility (
  session_id INTEGER NOT NULL,
  member_id INTEGER NOT NULL,
  token_issued_at TEXT NOT NULL,
  PRIMARY KEY (session_id, member_id),
  FOREIGN KEY (session_id) REFERENCES voting_sessions (id),
  FOREIGN KEY (member_id) REFERENCES members (id)
);

CREATE TABLE IF NOT EXISTS used_tokens (
  token_hash TEXT PRIMARY KEY,
  used_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ballots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  option_id INTEGER NOT NULL,
  rating INTEGER DEFAULT 5,
  candidate_member_id INTEGER,
  FOREIGN KEY (session_id) REFERENCES voting_sessions (id),
  FOREIGN KEY (option_id) REFERENCES voting_options (id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  member_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  FOREIGN KEY (member_id) REFERENCES members (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions (token);

CREATE TABLE IF NOT EXISTS access_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requester_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  scope TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 30,
  status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
  approver_id INTEGER,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  expires_at TEXT,
  FOREIGN KEY (requester_id) REFERENCES members (id),
  FOREIGN KEY (approver_id) REFERENCES members (id)
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  actor_handle TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  details TEXT,
  status TEXT NOT NULL,
  prev_hash TEXT,
  entry_hash TEXT
);

CREATE TABLE IF NOT EXISTS tasklets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id INTEGER NOT NULL,
  receiver_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  type TEXT DEFAULT 'TASKLET',
  category TEXT DEFAULT 'GENERAL',
  is_anonymous INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (sender_id) REFERENCES members (id),
  FOREIGN KEY (receiver_id) REFERENCES members (id)
);

CREATE TABLE IF NOT EXISTS ai_threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (member_id) REFERENCES members (id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL,
  sender_role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (thread_id) REFERENCES ai_threads (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ai_messages_thread ON ai_messages (thread_id);

CREATE TABLE IF NOT EXISTS member_memories (
  member_id INTEGER PRIMARY KEY,
  memory_data TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  FOREIGN KEY (member_id) REFERENCES members (id) ON DELETE CASCADE
);
