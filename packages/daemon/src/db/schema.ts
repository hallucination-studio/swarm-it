export const schema = `
CREATE TABLE IF NOT EXISTS team_runs (
  id TEXT PRIMARY KEY,
  external_run_id TEXT,
  title TEXT NOT NULL,
  requirement TEXT NOT NULL,
  repo_path TEXT,
  base_branch TEXT NOT NULL DEFAULT 'main',
  integration_branch TEXT,
  cli_type TEXT NOT NULL DEFAULT 'generic',
  worker_clis_json TEXT NOT NULL DEFAULT '[]',
  profiles_json TEXT NOT NULL DEFAULT '[]',
  gate_zero_json TEXT,
  enable_hedging INTEGER NOT NULL DEFAULT 1,
  mode TEXT NOT NULL DEFAULT 'EXPLORE_OR',
  max_concurrency INTEGER NOT NULL DEFAULT 4 CHECK (max_concurrency >= 1),
  candidate_count INTEGER NOT NULL DEFAULT 3 CHECK (candidate_count >= 1),
  verify_command TEXT,
  require_human_approval INTEGER NOT NULL DEFAULT 0,
  root_node_id TEXT,
  status TEXT NOT NULL,
  progress_pct REAL NOT NULL DEFAULT 0 CHECK (progress_pct >= 0 AND progress_pct <= 100),
  progress_source TEXT NOT NULL DEFAULT 'auto',
  total_nodes INTEGER NOT NULL DEFAULT 0 CHECK (total_nodes >= 0),
  completed_nodes INTEGER NOT NULL DEFAULT 0 CHECK (completed_nodes >= 0),
  ready_nodes INTEGER NOT NULL DEFAULT 0 CHECK (ready_nodes >= 0),
  active_member_count INTEGER NOT NULL DEFAULT 0 CHECK (active_member_count >= 0),
  total_member_count INTEGER NOT NULL DEFAULT 0 CHECK (total_member_count >= 0),
  peak_concurrent_members INTEGER NOT NULL DEFAULT 0 CHECK (peak_concurrent_members >= 0),
  circuit_break_count INTEGER NOT NULL DEFAULT 0 CHECK (circuit_break_count >= 0),
  auto_escalation_count INTEGER NOT NULL DEFAULT 0 CHECK (auto_escalation_count >= 0),
  falsification_count INTEGER NOT NULL DEFAULT 0 CHECK (falsification_count >= 0),
  hedged_pulse_count INTEGER NOT NULL DEFAULT 0 CHECK (hedged_pulse_count >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  total_tokens INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  setup_duration_ms REAL,
  parallel_duration_ms REAL,
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS frontier_nodes (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES team_runs(id) ON DELETE CASCADE,
  parent_node_id TEXT REFERENCES frontier_nodes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
  order_index INTEGER NOT NULL DEFAULT 0 CHECK (order_index >= 0),
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  contract_json TEXT NOT NULL DEFAULT '{}',
  candidate_count INTEGER NOT NULL DEFAULT 3 CHECK (candidate_count >= 1),
  spawned_candidates INTEGER NOT NULL DEFAULT 0 CHECK (spawned_candidates >= 0),
  require_human_approval INTEGER NOT NULL DEFAULT 0,
  winning_proposal_id TEXT,
  adjudication_rationale TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 2 CHECK (max_attempts >= 1),
  auto_escalated INTEGER NOT NULL DEFAULT 0,
  base_branch TEXT,
  branch_name TEXT,
  worktree_path TEXT,
  commit_sha TEXT,
  merged_into_parent INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  last_oracle_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS run_members (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES team_runs(id) ON DELETE CASCADE,
  node_id TEXT REFERENCES frontier_nodes(id) ON DELETE SET NULL,
  pulse_kind TEXT,
  lens TEXT,
  external_member_id TEXT,
  parent_member_id TEXT REFERENCES run_members(id) ON DELETE SET NULL,
  pending_parent_external_id TEXT,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  cli_type TEXT NOT NULL,
  profile_id TEXT,
  model TEXT,
  effort TEXT,
  hedged_from_member_id TEXT,
  status TEXT NOT NULL,
  current_work TEXT NOT NULL DEFAULT '',
  current_tool TEXT,
  worktree_path TEXT,
  branch_name TEXT,
  native_session_id TEXT,
  pid INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  total_tokens INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  last_cumulative_input INTEGER NOT NULL DEFAULT 0 CHECK (last_cumulative_input >= 0),
  last_cumulative_output INTEGER NOT NULL DEFAULT 0 CHECK (last_cumulative_output >= 0),
  last_cumulative_cache_read INTEGER NOT NULL DEFAULT 0 CHECK (last_cumulative_cache_read >= 0),
  last_cumulative_cache_write INTEGER NOT NULL DEFAULT 0 CHECK (last_cumulative_cache_write >= 0),
  last_cumulative_total INTEGER NOT NULL DEFAULT 0 CHECK (last_cumulative_total >= 0),
  turn_count INTEGER NOT NULL DEFAULT 0 CHECK (turn_count >= 0),
  tool_call_count INTEGER NOT NULL DEFAULT 0 CHECK (tool_call_count >= 0),
  error_count INTEGER NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  repeated_error_streak INTEGER NOT NULL DEFAULT 0 CHECK (repeated_error_streak >= 0),
  circuit_break_reason TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS node_proposals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES team_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES frontier_nodes(id) ON DELETE CASCADE,
  member_id TEXT REFERENCES run_members(id) ON DELETE SET NULL,
  cli_type TEXT NOT NULL,
  lens TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  contract_spec TEXT,
  verify_command TEXT,
  coupling_score REAL,
  proposed_slices_json TEXT NOT NULL DEFAULT '[]',
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  diff_summary TEXT,
  worktree_path TEXT,
  branch_name TEXT,
  commit_sha TEXT,
  oracle_result_json TEXT,
  judge_score REAL,
  judge_critique TEXT,
  status TEXT NOT NULL DEFAULT 'SUBMITTED',
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS falsification_entries (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES team_runs(id) ON DELETE CASCADE,
  node_id TEXT REFERENCES frontier_nodes(id) ON DELETE SET NULL,
  member_id TEXT REFERENCES run_members(id) ON DELETE SET NULL,
  source TEXT NOT NULL,
  hypothesis TEXT NOT NULL,
  evidence TEXT NOT NULL,
  constraint_rule TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS run_events (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES team_runs(id) ON DELETE CASCADE,
  node_id TEXT REFERENCES frontier_nodes(id) ON DELETE SET NULL,
  member_id TEXT REFERENCES run_members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  current_work TEXT,
  tool_name TEXT,
  decision_action TEXT,
  token_delta_json TEXT,
  duration_ms REAL,
  span_start_at TEXT,
  detail TEXT,
  error_text TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS model_capability_stats (
  profile_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  cli_type TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT 'default',
  effort TEXT NOT NULL DEFAULT 'medium',
  alpha REAL NOT NULL DEFAULT 2.0 CHECK (alpha > 0),
  beta REAL NOT NULL DEFAULT 1.0 CHECK (beta > 0),
  pass_rate REAL NOT NULL DEFAULT 0.67 CHECK (pass_rate >= 0 AND pass_rate <= 1),
  median_duration_ms REAL NOT NULL DEFAULT 30000.0 CHECK (median_duration_ms > 0),
  timeout_count INTEGER NOT NULL DEFAULT 0 CHECK (timeout_count >= 0),
  sample_count INTEGER NOT NULL DEFAULT 0 CHECK (sample_count >= 0),
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (profile_id, domain)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS runs_by_external_id
  ON team_runs(external_run_id) WHERE external_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS nodes_by_run ON frontier_nodes(run_id, order_index);
CREATE INDEX IF NOT EXISTS nodes_by_parent ON frontier_nodes(run_id, parent_node_id);
CREATE INDEX IF NOT EXISTS proposals_by_node ON node_proposals(run_id, node_id);
CREATE INDEX IF NOT EXISTS ledger_by_run ON falsification_entries(run_id);
CREATE INDEX IF NOT EXISTS members_by_run ON run_members(run_id);
CREATE INDEX IF NOT EXISTS members_by_node ON run_members(run_id, node_id);
CREATE UNIQUE INDEX IF NOT EXISTS members_by_external_id
  ON run_members(run_id, external_member_id) WHERE external_member_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS members_by_session
  ON run_members(run_id, native_session_id) WHERE native_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS members_by_pending_parent
  ON run_members(run_id, pending_parent_external_id) WHERE pending_parent_external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_by_run ON run_events(run_id);
CREATE INDEX IF NOT EXISTS events_by_run_kind ON run_events(run_id, kind);
CREATE INDEX IF NOT EXISTS events_by_member ON run_events(member_id);
`;
