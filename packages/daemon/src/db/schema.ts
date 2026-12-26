import { DEFAULT_MAX_CONTINUATION_TURNS, MAX_MAILBOX_HOPS } from "@swarm-it/protocol";

export const schema = `
CREATE TABLE IF NOT EXISTS agent_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cli_type TEXT NOT NULL,
  binary_path TEXT NOT NULL,
  args_json TEXT NOT NULL,
  env_json TEXT NOT NULL,
  tier TEXT NOT NULL,
  probe_status TEXT NOT NULL,
  pass_rate REAL NOT NULL,
  last_probed_at TEXT,
  probe_details_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  status TEXT NOT NULL,
  lead_member_id TEXT REFERENCES team_members(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS team_members (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  worktree_path TEXT,
  branch_name TEXT,
  native_session_id TEXT,
  transcript_path TEXT,
  lifecycle_state TEXT NOT NULL,
  pid INTEGER,
  strike_count INTEGER NOT NULL DEFAULT 0,
  continuation_count INTEGER NOT NULL DEFAULT 0,
  max_continuation_turns INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_CONTINUATION_TURNS},
  tool_error_count INTEGER NOT NULL DEFAULT 0,
  last_error_tool_name TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  spec_markdown TEXT NOT NULL,
  allowed_paths_json TEXT NOT NULL,
  verify_command TEXT,
  depends_on_json TEXT NOT NULL,
  assignee_member_id TEXT REFERENCES team_members(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  result_summary TEXT,
  first_pass INTEGER NOT NULL DEFAULT 1 CHECK(first_pass IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS mailbox_messages (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  from_member_id TEXT REFERENCES team_members(id) ON DELETE SET NULL,
  to_member_id TEXT NOT NULL REFERENCES team_members(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  content TEXT NOT NULL,
  hop_count INTEGER NOT NULL CHECK (hop_count >= 0 AND hop_count <= ${MAX_MAILBOX_HOPS}),
  delivered_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS lifecycle_events (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES team_members(id) ON DELETE CASCADE,
  event_kind TEXT NOT NULL,
  state_before TEXT NOT NULL,
  state_after TEXT NOT NULL,
  decision_action TEXT NOT NULL,
  duration_ms REAL,
  boundary_violation INTEGER NOT NULL CHECK(boundary_violation IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS members_by_profile ON team_members(profile_id);
CREATE INDEX IF NOT EXISTS members_by_team ON team_members(team_id);
CREATE INDEX IF NOT EXISTS tasks_by_team ON tasks(team_id);
CREATE INDEX IF NOT EXISTS tasks_by_assignee ON tasks(assignee_member_id);
CREATE INDEX IF NOT EXISTS messages_by_recipient ON mailbox_messages(team_id, to_member_id);
CREATE INDEX IF NOT EXISTS events_by_member ON lifecycle_events(member_id);
CREATE INDEX IF NOT EXISTS events_by_team ON lifecycle_events(team_id);
`;
