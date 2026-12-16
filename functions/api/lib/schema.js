let schemaInitialized = false;

export async function ensureSchema(env) {
  if (!env.DB || schemaInitialized) return;

  // Fast path: if latest tables & columns already exist, skip 35+ DDL round-trips on cold start
  try {
    await env.DB.prepare('SELECT 1 FROM task_review_decisions LIMIT 1').first();
    await env.DB.prepare('SELECT baseline_json FROM tasks LIMIT 1').first();
    schemaInitialized = true;
    return;
  } catch {
    // Fall through to full schema initialization/migration
  }
  const baseTables = [
    `CREATE TABLE IF NOT EXISTS members (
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
    )`,
    `CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT,
      track TEXT NOT NULL,
      assignee_id INTEGER,
      status TEXT NOT NULL DEFAULT 'TODO',
      deadline TEXT,
      deliverable_url TEXT,
      deliverable_notes TEXT,
      commit_links TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (assignee_id) REFERENCES members (id)
    )`,
    `CREATE TABLE IF NOT EXISTS meeting_slots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slot_code TEXT NOT NULL UNIQUE,
      slot_name TEXT NOT NULL,
      raw_url TEXT NOT NULL,
      last_used_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS calendar_events (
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
    )`,
    `CREATE TABLE IF NOT EXISTS voting_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      session_type TEXT NOT NULL DEFAULT 'PERFORMANCE',
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      total_eligible INTEGER DEFAULT 8,
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      closed_at TEXT,
      target_member_id INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS voting_options (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      candidate_member_id INTEGER,
      label TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS voting_eligibility (
      session_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      token_issued_at TEXT NOT NULL,
      PRIMARY KEY (session_id, member_id)
    )`,
    `CREATE TABLE IF NOT EXISTS used_tokens (
      token_hash TEXT PRIMARY KEY,
      used_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ballots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      option_id INTEGER NOT NULL,
      rating INTEGER DEFAULT 5,
      candidate_member_id INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      member_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS access_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      requester_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      reason TEXT NOT NULL,
      scope TEXT NOT NULL,
      duration_minutes INTEGER NOT NULL DEFAULT 30,
      status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
      approver_id INTEGER,
      task_id INTEGER,
      required_approvals INTEGER NOT NULL DEFAULT 2,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      expires_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS ticket_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      reviewer_id INTEGER NOT NULL,
      decision TEXT NOT NULL,
      feedback TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(ticket_id, reviewer_id)
    )`,
    `CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      actor_handle TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      details TEXT,
      status TEXT NOT NULL,
      prev_hash TEXT,
      entry_hash TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS tasklets (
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
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ai_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ai_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id INTEGER NOT NULL,
      sender_role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS member_memories (
      member_id INTEGER PRIMARY KEY,
      memory_data TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS task_review_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      reviewer_id INTEGER NOT NULL,
      submission_version INTEGER NOT NULL,
      artifact_url TEXT,
      decision TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL
    )`
  ];

  for (const ddl of baseTables) {
    try {
      await env.DB.prepare(ddl).run();
    } catch (e) { }
  }

  try {
    const slotCount = await env.DB.prepare('SELECT COUNT(*) as count FROM meeting_slots').first();
    if (!slotCount || slotCount.count === 0) {
      const defaultSlots = [
        [1, 'SLOT-01', 'Meeting Bridge 1', 'https://meet.google.com/kuw-amav-swf'],
        [2, 'SLOT-02', 'Meeting Bridge 2', 'https://meet.google.com/mzs-atxy-yja'],
        [3, 'SLOT-03', 'Meeting Bridge 3', 'https://meet.google.com/sdj-njyx-bwm'],
        [4, 'SLOT-04', 'Meeting Bridge 4', 'https://meet.google.com/zky-swdi-phk'],
        [5, 'SLOT-05', 'Meeting Bridge 5', 'https://meet.google.com/nvr-adyb-wmb'],
        [6, 'SLOT-06', 'Meeting Bridge 6', 'https://meet.google.com/sae-wkpe-rth']
      ];
      for (const [id, code, name, rawUrl] of defaultSlots) {
        await env.DB.prepare(
          'INSERT OR IGNORE INTO meeting_slots (id, slot_code, slot_name, raw_url, last_used_at) VALUES (?, ?, ?, ?, NULL)'
        ).bind(id, code, name, rawUrl).run();
      }
    }
  } catch (e) { }

  const alterColumns = [
    'ALTER TABLE members ADD COLUMN google_sub TEXT',
    'ALTER TABLE members ADD COLUMN email TEXT',
    'ALTER TABLE ballots ADD COLUMN rating INTEGER DEFAULT 5',
    'ALTER TABLE ballots ADD COLUMN candidate_member_id INTEGER',
    "ALTER TABLE tasklets ADD COLUMN type TEXT DEFAULT 'TASKLET'",
    "ALTER TABLE tasklets ADD COLUMN category TEXT DEFAULT 'GENERAL'",
    'ALTER TABLE tasklets ADD COLUMN is_anonymous INTEGER DEFAULT 0',
    'ALTER TABLE voting_sessions ADD COLUMN target_member_id INTEGER',
    'ALTER TABLE audit_events ADD COLUMN prev_hash TEXT',
    'ALTER TABLE audit_events ADD COLUMN entry_hash TEXT',
    'ALTER TABLE access_tickets ADD COLUMN task_id INTEGER',
    'ALTER TABLE access_tickets ADD COLUMN required_approvals INTEGER NOT NULL DEFAULT 2',
    'ALTER TABLE tasks ADD COLUMN commit_links TEXT',
    'ALTER TABLE tasks ADD COLUMN import_week_id TEXT',
    'ALTER TABLE tasks ADD COLUMN import_task_key TEXT',
    'ALTER TABLE tasks ADD COLUMN reviewer_id INTEGER',
    'ALTER TABLE tasks ADD COLUMN acceptance_json TEXT',
    'ALTER TABLE tasks ADD COLUMN baseline_json TEXT'
  ];
  for (const sql of alterColumns) {
    try {
      await env.DB.prepare(sql).run();
    } catch (e) { }
  }
  try {
    await env.DB.prepare(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_import_key ON tasks(import_week_id, import_task_key) WHERE import_week_id IS NOT NULL AND import_task_key IS NOT NULL'
    ).run();
  } catch (e) { }

  const hostEmail = (env && env.HOST_EMAIL) ? env.HOST_EMAIL.toLowerCase().trim() : null;
  const hostGithubId = (env && env.HOST_GITHUB_ID) ? Number(env.HOST_GITHUB_ID) : null;
  const hostHandle = (env && env.HOST_HANDLE) ? env.HOST_HANDLE.trim() : 'host';
  const hostName = (env && env.HOST_NAME) ? env.HOST_NAME.trim() : 'Team Host';
  try {
    await env.DB.prepare(`
      INSERT OR IGNORE INTO members (id, github_numeric_id, handle, name, role, team_track, email, is_host, is_allowed)
      VALUES (1, ?, ?, ?, 'Team Host & Lead', 'lead', ?, 1, 1)
    `).bind(hostGithubId, hostHandle, hostName, hostEmail).run();

    if (hostName && hostName !== 'Team Host') {
      await env.DB.prepare("UPDATE members SET name = ?, handle = ? WHERE id = 1 AND (name = 'Kartikay' OR name = 'Team Host')").bind(hostName, hostHandle).run();
    }
  } catch (e) { }

  try {
    const existingHost = await env.DB.prepare('SELECT id FROM members WHERE is_host = 1 LIMIT 1').first();
    if (!existingHost && hostEmail) {
      const designatedHost = await env.DB.prepare('SELECT id, is_host FROM members WHERE LOWER(email) = ? OR id = 1').bind(hostEmail).first();
      if (designatedHost) {
        await env.DB.prepare("UPDATE members SET is_host = 1, role = 'Team Host & Lead', team_track = 'lead', is_allowed = 1 WHERE id = ?").bind(designatedHost.id).run();
      }
    }
    await env.DB.prepare("UPDATE members SET team_track = 'backend' WHERE is_host = 0 AND team_track = 'lead'").run();
  } catch (e) { }

  schemaInitialized = true;
}
