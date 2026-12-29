-- ============================================================================
-- @agentswarm/core — Layer A Domain-Agnostic SQLite Schema (WAL + FTS5)
-- ZERO domain-specific tables or columns.
-- ============================================================================

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'readonly')),
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  pack_id TEXT NOT NULL DEFAULT 'generic',
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_projects_default ON projects (is_default);

CREATE TABLE IF NOT EXISTS work_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  is_terminal INTEGER NOT NULL DEFAULT 0 CHECK (is_terminal IN (0, 1)),
  postmortem_open INTEGER NOT NULL DEFAULT 0 CHECK (postmortem_open IN (0, 1)),
  postmortem_scopes_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  endpoints_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  solved_by_session_id TEXT,
  solved_by_member_id TEXT,
  solved_by_label TEXT,
  solved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_work_items_project_status ON work_items (project_id, status);
CREATE INDEX IF NOT EXISTS idx_work_items_project_terminal ON work_items (project_id, is_terminal);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  member_name TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  item_id TEXT REFERENCES work_items(id) ON DELETE SET NULL,
  host TEXT NOT NULL DEFAULT 'local',
  os TEXT NOT NULL DEFAULT 'unknown',
  harness TEXT NOT NULL DEFAULT 'unknown',
  model TEXT NOT NULL DEFAULT 'unknown',
  reliability_tier TEXT NOT NULL DEFAULT 'standard' CHECK (reliability_tier IN ('high', 'standard', 'lottery')),
  role TEXT NOT NULL DEFAULT 'solver' CHECK (role IN ('solver', 'verifier', 'distiller', 'advisor')),
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'IDLE', 'STOPPED', 'EXPIRED')),
  step_count INTEGER NOT NULL DEFAULT 0,
  max_steps INTEGER,
  max_duration_sec INTEGER,
  last_seen_seq INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  last_heartbeat_at TEXT NOT NULL,
  stopped_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_project_status ON sessions (project_id, status);
CREATE INDEX IF NOT EXISTS idx_sessions_item_status ON sessions (item_id, status);

CREATE TABLE IF NOT EXISTS resource_leases (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  resource_key TEXT NOT NULL,
  resource_type TEXT NOT NULL DEFAULT 'generic',
  endpoint TEXT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  member_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RELEASED', 'EXPIRED', 'REVOKED')),
  ttl_sec INTEGER NOT NULL DEFAULT 180,
  max_uses INTEGER,
  uses_count INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  released_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_resource_leases_active ON resource_leases (project_id, resource_key, status);
CREATE INDEX IF NOT EXISTS idx_resource_leases_item ON resource_leases (item_id, status);

CREATE TABLE IF NOT EXISTS claims (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'EXCLUSIVE' CHECK (mode IN ('EXCLUSIVE', 'RACE_LOTTERY')),
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  member_name TEXT NOT NULL,
  resource_lease_id TEXT REFERENCES resource_leases(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RELEASED', 'EXPIRED', 'REVOKED')),
  outcome TEXT CHECK (outcome IN ('DONE', 'PARKED', 'DEAD_END', 'REFUSED_BY_FILTER')),
  exact_blocker TEXT,
  handover_note TEXT,
  ttl_sec INTEGER NOT NULL DEFAULT 300,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  released_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_claims_item_scope ON claims (item_id, scope_key, status);
CREATE INDEX IF NOT EXISTS idx_claims_session ON claims (session_id, status);

CREATE TABLE IF NOT EXISTS board_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT REFERENCES work_items(id) ON DELETE CASCADE,
  channel TEXT NOT NULL DEFAULT 'main',
  kind TEXT NOT NULL DEFAULT 'MESSAGE',
  author_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  author_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  channel_mentions_json TEXT NOT NULL DEFAULT '[]',
  reply_to_seqs_json TEXT NOT NULL DEFAULT '[]',
  request_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_events_project_seq ON board_events (project_id, seq);
CREATE INDEX IF NOT EXISTS idx_board_events_item_seq ON board_events (item_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS idx_board_events_request_id
  ON board_events (project_id, request_id)
  WHERE request_id IS NOT NULL AND request_id <> '';

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'OTHER',
  filename TEXT NOT NULL,
  logical_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  repro_cmd TEXT,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  verified_by_session_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_artifacts_item ON artifacts (item_id, created_at);
CREATE INDEX IF NOT EXISTS idx_artifacts_sha ON artifacts (sha256);

CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  claim_id TEXT REFERENCES claims(id) ON DELETE SET NULL,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL,
  reliability_tier TEXT NOT NULL DEFAULT 'standard',
  trust_state TEXT NOT NULL DEFAULT 'VERIFIED' CHECK (trust_state IN ('VERIFIED', 'UNVERIFIED', 'DISPUTED')),
  verified_by_session_id TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail_doc TEXT,
  repro_cmd TEXT,
  artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_findings_item ON findings (item_id, trust_state, created_at);

CREATE TABLE IF NOT EXISTS dead_ends (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  claim_id TEXT REFERENCES claims(id) ON DELETE SET NULL,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail_doc TEXT,
  invalidation_cond TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  invalidated_at TEXT,
  invalidated_by_finding_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dead_ends_item ON dead_ends (item_id, created_at);

CREATE TABLE IF NOT EXISTS directives (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT REFERENCES work_items(id) ON DELETE CASCADE,
  target_session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('CONTINUE', 'HANDOVER_SOON', 'STEER', 'PIVOT', 'PAUSE', 'STOP_IMMEDIATELY', 'DUMP_STATE_AND_STOP')),
  reason TEXT NOT NULL DEFAULT '',
  issued_by TEXT NOT NULL DEFAULT 'system',
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED', 'ACKED', 'EXPIRED')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  acked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_directives_target ON directives (project_id, item_id, target_session_id, status);

CREATE TABLE IF NOT EXISTS approval_tickets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  pack_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  requested_by_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  requested_by_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  requester_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  resolution_note TEXT,
  resolved_by_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_approvals_project_status ON approval_tickets (project_id, status);
CREATE INDEX IF NOT EXISTS idx_approvals_item ON approval_tickets (item_id, status);

CREATE TABLE IF NOT EXISTS pack_records (
  id TEXT PRIMARY KEY,
  pack_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT REFERENCES work_items(id) ON DELETE CASCADE,
  record_type TEXT NOT NULL,
  dedup_key TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_by_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  created_by_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pack_records_lookup ON pack_records (pack_id, item_id, record_type, status);
CREATE INDEX IF NOT EXISTS idx_pack_records_dedup ON pack_records (pack_id, item_id, record_type, dedup_key);

CREATE TABLE IF NOT EXISTS memory_items (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('work_item', 'project', 'team')),
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  source_item_id TEXT REFERENCES work_items(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('PITFALL', 'ENV_FIX', 'TRICK', 'SKILL_CARD', 'PLAYBOOK', 'NOTE')),
  category TEXT NOT NULL DEFAULT 'general',
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail_doc TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ACTIVE', 'QUARANTINED', 'DEPRECATED')),
  revision INTEGER NOT NULL DEFAULT 1,
  hit_count INTEGER NOT NULL DEFAULT 0,
  useful_votes INTEGER NOT NULL DEFAULT 0,
  fail_votes INTEGER NOT NULL DEFAULT 0,
  author_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT 'system',
  promoted_automatically INTEGER NOT NULL DEFAULT 0 CHECK (promoted_automatically IN (0, 1)),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_items_scope_status ON memory_items (scope, status, category);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_items_fts USING fts5(
  memory_id UNINDEXED,
  title_tokens,
  summary_tokens,
  body_tokens,
  tags_tokens,
  category_tokens,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS skill_deltas (
  id TEXT PRIMARY KEY,
  memory_item_id TEXT NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('CREATE', 'PATCH', 'ROLLBACK', 'STATUS_CHANGE')),
  prev_title TEXT,
  prev_summary TEXT,
  prev_detail_doc TEXT,
  prev_status TEXT,
  next_title TEXT NOT NULL,
  next_summary TEXT NOT NULL,
  next_detail_doc TEXT,
  next_status TEXT NOT NULL,
  rationale TEXT NOT NULL DEFAULT '',
  source_item_id TEXT REFERENCES work_items(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_skill_deltas_item_rev ON skill_deltas (memory_item_id, revision);

CREATE TABLE IF NOT EXISTS memory_votes (
  id TEXT PRIMARY KEY,
  memory_item_id TEXT NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  voter_key TEXT NOT NULL,
  vote TEXT NOT NULL CHECK (vote IN ('useful', 'misleading')),
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_votes_item ON memory_votes (memory_item_id, created_at);
