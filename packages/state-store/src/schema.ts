export const CURRENT_SCHEMA_VERSION = 1;

export const INITIAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  bare_mirror_path TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paired_capsules (
  id TEXT PRIMARY KEY,
  upstream_task_id TEXT NOT NULL,
  downstream_task_ids_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'COMPLETED', 'ABORTED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  capsule_id TEXT,
  title TEXT NOT NULL,
  source_issue_ref TEXT,
  priority INTEGER NOT NULL CHECK (priority BETWEEN 0 AND 3),
  state TEXT NOT NULL,
  previous_state TEXT,
  worktree_path TEXT,
  branch_name TEXT,
  base_sha TEXT,
  candidate_sha TEXT,
  reviewed_sha TEXT,
  merged_sha TEXT,
  active_ticket_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  review_rejection_count INTEGER NOT NULL DEFAULT 0,
  granted_redline_globs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_queue
  ON tasks(state, priority ASC, created_at ASC);

CREATE TABLE IF NOT EXISTS lease_sequences (
  resource_key TEXT PRIMARY KEY,
  last_fencing_token INTEGER NOT NULL CHECK (last_fencing_token >= 1)
);

CREATE TABLE IF NOT EXISTS leases (
  resource_key TEXT PRIMARY KEY,
  owner_worker_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1),
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_leases_expires
  ON leases(expires_at_ms);

CREATE TABLE IF NOT EXISTS decision_tickets (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'RESOLVED', 'EXPIRED', 'SUPERSEDED')),
  tldr TEXT NOT NULL,
  base_head_sha TEXT NOT NULL,
  parked_from_state TEXT NOT NULL,
  evidence_links_json TEXT NOT NULL,
  options_json TEXT NOT NULL,
  notify_channels_json TEXT NOT NULL,
  hmac_signature TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_decision_tickets_task
  ON decision_tickets(task_id, status);

CREATE TABLE IF NOT EXISTS decision_resolutions (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL UNIQUE REFERENCES decision_tickets(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  selected_option_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  delivery_id TEXT NOT NULL UNIQUE,
  reviewed_head_sha TEXT NOT NULL,
  guidance_note TEXT,
  granted_redline_globs_json TEXT NOT NULL,
  hmac_verified INTEGER NOT NULL CHECK (hmac_verified = 1),
  raw_payload_sha256 TEXT NOT NULL,
  resolved_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  ticket_id TEXT,
  payload_sha256 TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS release_ledger (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  channel TEXT NOT NULL,
  version TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PUBLISHED', 'SOAKING', 'PROMOTED', 'ABORTED')),
  soak_started_at TEXT NOT NULL,
  soak_expires_at TEXT NOT NULL,
  promoted_at TEXT
);

CREATE TABLE IF NOT EXISTS audit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  fencing_token INTEGER,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  event_hash TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events ledger is append-only immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events ledger is append-only immutable');
END;
`;
