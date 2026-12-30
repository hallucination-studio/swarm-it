import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import {
  AgentProfileSchema,
  ContractSpecSchema,
  FalsificationEntrySchema,
  FrontierNodeSchema,
  GateZeroDecisionSchema,
  ModelCapabilityStatSchema,
  NodeProposalSchema,
  OracleResultSchema,
  ProposedSliceSchema,
  RunEventRecordSchema,
  RunMemberSchema,
  TeamRunSchema,
  TokenUsageSchema,
  type AgentProfile,
  type CapabilityDomain,
  type CliType,
  type ContractSpec,
  type FalsificationEntry,
  type FalsificationSource,
  type FrontierNode,
  type FrontierNodeKind,
  type FrontierNodeStatus,
  type GateZeroDecision,
  type MemberRole,
  type MemberStatus,
  type ModelCapabilityStat,
  type NodeProposal,
  type OracleResult,
  type ProgressSource,
  type ProposalStatus,
  type ProposedSlice,
  type PulseKind,
  type ReasoningEffort,
  type RunEventRecord,
  type RunMember,
  type RunMode,
  type RunStatus,
  type TeamRun,
  type TokenUsage,
} from "@swarm-it/protocol";
import { z } from "zod";
import { schema } from "./schema.js";

type Row = Record<string, SQLOutputValue>;

const ACTIVE_MEMBER_STATUSES: readonly MemberStatus[] = [
  "SPAWNING",
  "ACTIVE",
  "TOOL_ACTIVE",
  "WAITING",
];

const now = () => new Date().toISOString();

export const EMPTY_TOKEN_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
};

export interface CreateRunInput {
  id?: string;
  externalRunId?: string | null;
  title: string;
  requirement: string;
  repoPath?: string | null;
  baseBranch?: string;
  integrationBranch?: string | null;
  cliType?: CliType;
  workerClis?: CliType[];
  profiles?: AgentProfile[];
  gateZeroDecision?: GateZeroDecision | null;
  enableHedging?: boolean;
  mode?: RunMode;
  maxConcurrency?: number;
  candidateCount?: number;
  verifyCommand?: string | null;
  requireHumanApproval?: boolean;
  rootNodeId?: string | null;
  status?: RunStatus;
  progressPct?: number;
  progressSource?: ProgressSource;
  summary?: string | null;
}

export interface CreateFrontierNodeInput {
  id?: string;
  parentNodeId?: string | null;
  kind: FrontierNodeKind;
  status?: FrontierNodeStatus;
  title: string;
  prompt: string;
  depth?: number;
  orderIndex?: number;
  dependsOnNodeIds?: string[];
  contract?: Partial<ContractSpec>;
  candidateCount?: number;
  spawnedCandidates?: number;
  requireHumanApproval?: boolean;
  attemptCount?: number;
  maxAttempts?: number;
  autoEscalated?: boolean;
  baseBranch?: string | null;
  branchName?: string | null;
  worktreePath?: string | null;
  commitSha?: string | null;
  mergedIntoParent?: boolean;
  summary?: string | null;
}

export interface CreateNodeProposalInput {
  id?: string;
  nodeId: string;
  memberId?: string | null;
  cliType: CliType;
  lens?: string | null;
  title: string;
  summary: string;
  contractSpec?: string | null;
  verifyCommand?: string | null;
  couplingScore?: number | null;
  proposedSlices?: ProposedSlice[];
  changedFiles?: string[];
  diffSummary?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  commitSha?: string | null;
  oracleResult?: OracleResult | null;
  judgeScore?: number | null;
  judgeCritique?: string | null;
  status?: ProposalStatus;
}

export interface CreateFalsificationInput {
  id?: string;
  nodeId?: string | null;
  memberId?: string | null;
  source: FalsificationSource;
  hypothesis: string;
  evidence: string;
  constraintRule?: string;
}

export interface CreateMemberInput {
  id?: string;
  nodeId?: string | null;
  pulseKind?: PulseKind | null;
  lens?: string | null;
  externalMemberId?: string | null;
  parentMemberId?: string | null;
  pendingParentExternalId?: string | null;
  name: string;
  role?: MemberRole;
  cliType?: CliType;
  profileId?: string | null;
  model?: string | null;
  effort?: ReasoningEffort | null;
  hedgedFromMemberId?: string | null;
  status?: MemberStatus;
  currentWork?: string;
  currentTool?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  nativeSessionId?: string | null;
  pid?: number | null;
}

export interface MemberInternal extends RunMember {
  pendingParentExternalId: string | null;
  lastCumulative: TokenUsage;
}

export type FrontierNodePatch = Partial<Omit<FrontierNode, "id" | "runId" | "createdAt" | "updatedAt">>;
export type NodeProposalPatch = Partial<Omit<NodeProposal, "id" | "runId" | "nodeId" | "createdAt">>;
export type MemberPatch = Partial<Omit<RunMember, "id" | "runId" | "startedAt" | "updatedAt">> & {
  pendingParentExternalId?: string | null;
  lastCumulative?: TokenUsage;
};
export type RunPatch = Partial<Omit<TeamRun, "id" | "createdAt" | "updatedAt">>;

function toSql(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  return JSON.stringify(value);
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeProgressSource(raw: unknown): ProgressSource {
  if (raw === "frontier" || raw === "explicit" || raw === "auto") return raw;
  if (raw === "work_items") return "frontier";
  return "auto";
}

function rowToRun(row: Row): TeamRun {
  return TeamRunSchema.parse({
    id: row.id,
    externalRunId: row.external_run_id,
    title: row.title,
    requirement: row.requirement,
    repoPath: row.repo_path,
    baseBranch: row.base_branch,
    integrationBranch: row.integration_branch ?? null,
    cliType: row.cli_type,
    workerClis: parseJson<CliType[]>(row.worker_clis_json, []),
    profiles: z.array(AgentProfileSchema).parse(parseJson<unknown[]>(row.profiles_json, [])),
    gateZeroDecision: row.gate_zero_json
      ? GateZeroDecisionSchema.parse(parseJson<unknown>(row.gate_zero_json, null))
      : null,
    enableHedging: row.enable_hedging === undefined || row.enable_hedging === null ? true : Boolean(row.enable_hedging),
    mode: typeof row.mode === "string" ? row.mode : "EXPLORE_OR",
    maxConcurrency: Number(row.max_concurrency ?? 4),
    candidateCount: Number(row.candidate_count ?? 3),
    verifyCommand: row.verify_command ?? null,
    requireHumanApproval: Boolean(row.require_human_approval),
    rootNodeId: row.root_node_id ?? null,
    status: row.status,
    progressPct: Number(row.progress_pct ?? 0),
    progressSource: normalizeProgressSource(row.progress_source),
    totalNodes: Number(row.total_nodes ?? 0),
    completedNodes: Number(row.completed_nodes ?? 0),
    readyNodes: Number(row.ready_nodes ?? 0),
    activeMemberCount: Number(row.active_member_count ?? 0),
    totalMemberCount: Number(row.total_member_count ?? 0),
    peakConcurrentMembers: Number(row.peak_concurrent_members ?? 0),
    circuitBreakCount: Number(row.circuit_break_count ?? 0),
    autoEscalationCount: Number(row.auto_escalation_count ?? 0),
    falsificationCount: Number(row.falsification_count ?? 0),
    hedgedPulseCount: Number(row.hedged_pulse_count ?? 0),
    tokenUsage: {
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      cacheReadTokens: Number(row.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
      totalTokens: Number(row.total_tokens ?? 0),
    },
    setupDurationMs: row.setup_duration_ms,
    parallelDurationMs: row.parallel_duration_ms,
    summary: row.summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  });
}

function rowToNode(row: Row): FrontierNode {
  return FrontierNodeSchema.parse({
    id: row.id,
    runId: row.run_id,
    parentNodeId: row.parent_node_id,
    kind: row.kind,
    status: row.status,
    title: row.title,
    prompt: row.prompt,
    depth: Number(row.depth ?? 0),
    orderIndex: Number(row.order_index ?? 0),
    dependsOnNodeIds: parseJson<string[]>(row.depends_on_json, []),
    contract: ContractSpecSchema.parse(parseJson<Record<string, unknown>>(row.contract_json, {})),
    candidateCount: Number(row.candidate_count ?? 3),
    spawnedCandidates: Number(row.spawned_candidates ?? 0),
    requireHumanApproval: Boolean(row.require_human_approval),
    winningProposalId: row.winning_proposal_id,
    adjudicationRationale: row.adjudication_rationale,
    attemptCount: Number(row.attempt_count ?? 0),
    maxAttempts: Number(row.max_attempts ?? 2),
    autoEscalated: Boolean(row.auto_escalated),
    baseBranch: row.base_branch,
    branchName: row.branch_name,
    worktreePath: row.worktree_path,
    commitSha: row.commit_sha,
    mergedIntoParent: Boolean(row.merged_into_parent),
    summary: row.summary,
    lastOracle: row.last_oracle_json
      ? OracleResultSchema.parse(parseJson<unknown>(row.last_oracle_json, null))
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  });
}

function rowToProposal(row: Row): NodeProposal {
  return NodeProposalSchema.parse({
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    memberId: row.member_id,
    cliType: row.cli_type,
    lens: row.lens,
    title: row.title,
    summary: row.summary,
    contractSpec: row.contract_spec,
    verifyCommand: row.verify_command,
    couplingScore: row.coupling_score,
    proposedSlices: z.array(ProposedSliceSchema).parse(parseJson<unknown[]>(row.proposed_slices_json, [])),
    changedFiles: parseJson<string[]>(row.changed_files_json, []),
    diffSummary: row.diff_summary,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    commitSha: row.commit_sha,
    oracleResult: row.oracle_result_json
      ? OracleResultSchema.parse(parseJson<unknown>(row.oracle_result_json, null))
      : null,
    judgeScore: row.judge_score,
    judgeCritique: row.judge_critique,
    status: row.status,
    createdAt: row.created_at,
  });
}

function rowToFalsification(row: Row): FalsificationEntry {
  return FalsificationEntrySchema.parse({
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    memberId: row.member_id,
    source: row.source,
    hypothesis: row.hypothesis,
    evidence: row.evidence,
    constraintRule: row.constraint_rule,
    createdAt: row.created_at,
  });
}

function rowToMemberInternal(row: Row): MemberInternal {
  const member = RunMemberSchema.parse({
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id ?? null,
    pulseKind: row.pulse_kind ?? null,
    lens: row.lens ?? null,
    externalMemberId: row.external_member_id,
    parentMemberId: row.parent_member_id,
    name: row.name,
    role: row.role,
    cliType: row.cli_type,
    profileId: row.profile_id ?? null,
    model: row.model,
    effort: row.effort ?? null,
    hedgedFromMemberId: row.hedged_from_member_id ?? null,
    status: row.status,
    currentWork: row.current_work,
    currentTool: row.current_tool,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    nativeSessionId: row.native_session_id,
    pid: row.pid,
    tokenUsage: {
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      cacheReadTokens: Number(row.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
      totalTokens: Number(row.total_tokens ?? 0),
    },
    turnCount: Number(row.turn_count ?? 0),
    toolCallCount: Number(row.tool_call_count ?? 0),
    errorCount: Number(row.error_count ?? 0),
    repeatedErrorStreak: Number(row.repeated_error_streak ?? 0),
    circuitBreakReason: row.circuit_break_reason ?? null,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  });
  return {
    ...member,
    pendingParentExternalId: typeof row.pending_parent_external_id === "string"
      ? row.pending_parent_external_id
      : null,
    lastCumulative: TokenUsageSchema.parse({
      inputTokens: Number(row.last_cumulative_input ?? 0),
      outputTokens: Number(row.last_cumulative_output ?? 0),
      cacheReadTokens: Number(row.last_cumulative_cache_read ?? 0),
      cacheWriteTokens: Number(row.last_cumulative_cache_write ?? 0),
      totalTokens: Number(row.last_cumulative_total ?? 0),
    }),
  };
}

function stripInternal(internal: MemberInternal): RunMember {
  const { pendingParentExternalId: _p, lastCumulative: _l, ...member } = internal;
  return member;
}

function rowToEvent(row: Row): RunEventRecord {
  return RunEventRecordSchema.parse({
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id ?? null,
    memberId: row.member_id,
    kind: row.kind,
    summary: row.summary,
    currentWork: row.current_work,
    toolName: row.tool_name,
    decisionAction: row.decision_action,
    tokenDelta: typeof row.token_delta_json === "string" ? JSON.parse(row.token_delta_json) : null,
    durationMs: row.duration_ms,
    ...(row.span_start_at != null ? { spanStartAt: row.span_start_at } : {}),
    ...(row.detail != null ? { detail: row.detail } : {}),
    ...(row.error_text != null ? { errorText: row.error_text } : {}),
    createdAt: row.created_at,
  });
}

function rowToCapabilityStat(row: Row): ModelCapabilityStat {
  return ModelCapabilityStatSchema.parse({
    profileId: row.profile_id,
    domain: row.domain,
    cliType: row.cli_type,
    model: row.model ?? "default",
    effort: row.effort ?? "medium",
    alpha: Number(row.alpha ?? 2),
    beta: Number(row.beta ?? 1),
    passRate: Number(row.pass_rate ?? 0.67),
    medianDurationMs: Number(row.median_duration_ms ?? 30_000),
    timeoutCount: Number(row.timeout_count ?? 0),
    sampleCount: Number(row.sample_count ?? 0),
    lastError: row.last_error ?? null,
    updatedAt: row.updated_at,
  });
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    return false;
  }
}

export class SwarmDatabase {
  readonly db: DatabaseSync;
  private readonly stmts = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  constructor(dbPath = ":memory:") {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16000; PRAGMA temp_store = MEMORY;");
    this.migrateExistingTablesBeforeSchema();
    this.db.exec(schema);
  }

  private migrateExistingTablesBeforeSchema(): void {
    const ensureColumns = (table: string, defs: Array<[string, string]>) => {
      const existing = new Set(
        this.db.prepare(`PRAGMA table_info(${table})`).all().map(r => String(r.name)),
      );
      if (existing.size === 0) return;
      for (const [col, ddl] of defs) {
        if (!existing.has(col)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
        }
      }
    };

    ensureColumns("team_runs", [
      ["integration_branch", "TEXT"],
      ["worker_clis_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["profiles_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["gate_zero_json", "TEXT"],
      ["enable_hedging", "INTEGER NOT NULL DEFAULT 1"],
      ["mode", "TEXT NOT NULL DEFAULT 'EXPLORE_OR'"],
      ["max_concurrency", "INTEGER NOT NULL DEFAULT 4"],
      ["candidate_count", "INTEGER NOT NULL DEFAULT 3"],
      ["verify_command", "TEXT"],
      ["require_human_approval", "INTEGER NOT NULL DEFAULT 0"],
      ["root_node_id", "TEXT"],
      ["total_nodes", "INTEGER NOT NULL DEFAULT 0"],
      ["completed_nodes", "INTEGER NOT NULL DEFAULT 0"],
      ["ready_nodes", "INTEGER NOT NULL DEFAULT 0"],
      ["circuit_break_count", "INTEGER NOT NULL DEFAULT 0"],
      ["auto_escalation_count", "INTEGER NOT NULL DEFAULT 0"],
      ["falsification_count", "INTEGER NOT NULL DEFAULT 0"],
      ["hedged_pulse_count", "INTEGER NOT NULL DEFAULT 0"],
    ]);

    ensureColumns("run_members", [
      ["node_id", "TEXT"],
      ["pulse_kind", "TEXT"],
      ["lens", "TEXT"],
      ["profile_id", "TEXT"],
      ["effort", "TEXT"],
      ["hedged_from_member_id", "TEXT"],
      ["repeated_error_streak", "INTEGER NOT NULL DEFAULT 0"],
      ["circuit_break_reason", "TEXT"],
    ]);

    ensureColumns("run_events", [
      ["node_id", "TEXT"],
      ["span_start_at", "TEXT"],
      ["detail", "TEXT"],
      ["error_text", "TEXT"],
    ]);
  }

  private stmt(sql: string): ReturnType<DatabaseSync["prepare"]> {
    let statement = this.stmts.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.stmts.set(sql, statement);
    }
    return statement;
  }

  close(): void {
    this.stmts.clear();
    this.db.close();
  }

  transaction<T>(operation: () => T): T {
    this.db.exec("SAVEPOINT swarm_operation");
    try {
      const result = operation();
      this.db.exec("RELEASE swarm_operation");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK TO swarm_operation; RELEASE swarm_operation");
      throw error;
    }
  }

  createRun(input: CreateRunInput): TeamRun {
    const timestamp = now();
    const cliType = input.cliType ?? "generic";
    const run = TeamRunSchema.parse({
      id: input.id ?? randomUUID(),
      externalRunId: input.externalRunId ?? null,
      title: input.title,
      requirement: input.requirement,
      repoPath: input.repoPath ?? null,
      baseBranch: input.baseBranch ?? "main",
      integrationBranch: input.integrationBranch ?? null,
      cliType,
      workerClis: input.workerClis && input.workerClis.length > 0 ? input.workerClis : [cliType],
      profiles: input.profiles ?? [],
      gateZeroDecision: input.gateZeroDecision ?? null,
      enableHedging: input.enableHedging ?? true,
      mode: input.mode ?? "EXPLORE_OR",
      maxConcurrency: input.maxConcurrency ?? 4,
      candidateCount: input.candidateCount ?? 3,
      verifyCommand: input.verifyCommand ?? null,
      requireHumanApproval: input.requireHumanApproval ?? false,
      rootNodeId: input.rootNodeId ?? null,
      status: input.status ?? "RUNNING",
      progressPct: input.progressPct ?? 0,
      progressSource: input.progressSource ?? "auto",
      totalNodes: 0,
      completedNodes: 0,
      readyNodes: 0,
      activeMemberCount: 0,
      totalMemberCount: 0,
      peakConcurrentMembers: 0,
      circuitBreakCount: 0,
      autoEscalationCount: 0,
      falsificationCount: 0,
      hedgedPulseCount: 0,
      tokenUsage: { ...EMPTY_TOKEN_USAGE },
      setupDurationMs: null,
      parallelDurationMs: null,
      summary: input.summary ?? null,
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
    });

    const row = this.db.prepare(`
      INSERT INTO team_runs (
        id, external_run_id, title, requirement, repo_path, base_branch, integration_branch,
        cli_type, worker_clis_json, profiles_json, gate_zero_json, enable_hedging, mode,
        max_concurrency, candidate_count, verify_command,
        require_human_approval, root_node_id, status, progress_pct, progress_source,
        total_nodes, completed_nodes, ready_nodes,
        active_member_count, total_member_count, peak_concurrent_members,
        circuit_break_count, auto_escalation_count, falsification_count, hedged_pulse_count,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens,
        setup_duration_ms, parallel_duration_ms, summary, created_at, updated_at, completed_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
      RETURNING *
    `).get(
      toSql(run.id), toSql(run.externalRunId), toSql(run.title), toSql(run.requirement),
      toSql(run.repoPath), toSql(run.baseBranch), toSql(run.integrationBranch),
      toSql(run.cliType), toSql(run.workerClis), toSql(run.profiles),
      toSql(run.gateZeroDecision), toSql(run.enableHedging), toSql(run.mode),
      toSql(run.maxConcurrency), toSql(run.candidateCount), toSql(run.verifyCommand),
      toSql(run.requireHumanApproval), toSql(run.rootNodeId), toSql(run.status),
      toSql(run.progressPct), toSql(run.progressSource ?? "auto"),
      toSql(run.totalNodes), toSql(run.completedNodes), toSql(run.readyNodes),
      toSql(run.activeMemberCount), toSql(run.totalMemberCount), toSql(run.peakConcurrentMembers),
      toSql(run.circuitBreakCount), toSql(run.autoEscalationCount),
      toSql(run.falsificationCount), toSql(run.hedgedPulseCount),
      toSql(run.tokenUsage.inputTokens), toSql(run.tokenUsage.outputTokens),
      toSql(run.tokenUsage.cacheReadTokens), toSql(run.tokenUsage.cacheWriteTokens), toSql(run.tokenUsage.totalTokens),
      toSql(run.setupDurationMs), toSql(run.parallelDurationMs), toSql(run.summary),
      toSql(run.createdAt), toSql(run.updatedAt), toSql(run.completedAt),
    )!;
    return rowToRun(row);
  }

  getRun(id: string): TeamRun | null {
    const row = this.stmt("SELECT * FROM team_runs WHERE id = ?").get(id);
    return row ? rowToRun(row) : null;
  }

  getRunByExternalId(externalRunId: string): TeamRun | null {
    const row = this.db.prepare("SELECT * FROM team_runs WHERE external_run_id = ?").get(externalRunId);
    return row ? rowToRun(row) : null;
  }

  listRuns(): TeamRun[] {
    return this.stmt("SELECT * FROM team_runs ORDER BY created_at DESC, rowid DESC").all().map(rowToRun);
  }

  updateRun(id: string, patch: RunPatch): TeamRun {
    const current = this.getRun(id);
    if (!current) throw new Error(`Unknown run id: ${id}`);
    const next = TeamRunSchema.parse({
      ...current,
      ...patch,
      id,
      createdAt: current.createdAt,
      updatedAt: now(),
      tokenUsage: patch.tokenUsage ?? current.tokenUsage,
    });

    const row = this.db.prepare(`
      UPDATE team_runs SET
        external_run_id = ?, title = ?, requirement = ?, repo_path = ?, base_branch = ?,
        integration_branch = ?, cli_type = ?, worker_clis_json = ?, profiles_json = ?,
        gate_zero_json = ?, enable_hedging = ?, mode = ?,
        max_concurrency = ?, candidate_count = ?, verify_command = ?, require_human_approval = ?,
        root_node_id = ?, status = ?, progress_pct = ?, progress_source = ?,
        total_nodes = ?, completed_nodes = ?, ready_nodes = ?,
        active_member_count = ?, total_member_count = ?, peak_concurrent_members = ?,
        circuit_break_count = ?, auto_escalation_count = ?, falsification_count = ?, hedged_pulse_count = ?,
        input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?, total_tokens = ?,
        setup_duration_ms = ?, parallel_duration_ms = ?, summary = ?,
        updated_at = ?, completed_at = ?
      WHERE id = ?
      RETURNING *
    `).get(
      toSql(next.externalRunId), toSql(next.title), toSql(next.requirement),
      toSql(next.repoPath), toSql(next.baseBranch), toSql(next.integrationBranch),
      toSql(next.cliType), toSql(next.workerClis), toSql(next.profiles),
      toSql(next.gateZeroDecision), toSql(next.enableHedging), toSql(next.mode),
      toSql(next.maxConcurrency), toSql(next.candidateCount), toSql(next.verifyCommand),
      toSql(next.requireHumanApproval), toSql(next.rootNodeId), toSql(next.status),
      toSql(next.progressPct), toSql(next.progressSource ?? "auto"),
      toSql(next.totalNodes), toSql(next.completedNodes), toSql(next.readyNodes),
      toSql(next.activeMemberCount), toSql(next.totalMemberCount), toSql(next.peakConcurrentMembers),
      toSql(next.circuitBreakCount), toSql(next.autoEscalationCount),
      toSql(next.falsificationCount), toSql(next.hedgedPulseCount),
      toSql(next.tokenUsage.inputTokens), toSql(next.tokenUsage.outputTokens),
      toSql(next.tokenUsage.cacheReadTokens), toSql(next.tokenUsage.cacheWriteTokens), toSql(next.tokenUsage.totalTokens),
      toSql(next.setupDurationMs), toSql(next.parallelDurationMs), toSql(next.summary),
      toSql(next.updatedAt), toSql(next.completedAt), id,
    )!;
    return rowToRun(row);
  }

  deleteRun(id: string): boolean {
    return this.db.prepare("DELETE FROM team_runs WHERE id = ?").run(id).changes !== 0;
  }

  createNode(runId: string, input: CreateFrontierNodeInput): FrontierNode {
    const timestamp = now();
    const node = FrontierNodeSchema.parse({
      id: input.id ?? randomUUID(),
      runId,
      parentNodeId: input.parentNodeId ?? null,
      kind: input.kind,
      status: input.status ?? "READY",
      title: input.title,
      prompt: input.prompt,
      depth: input.depth ?? 0,
      orderIndex: input.orderIndex ?? 0,
      dependsOnNodeIds: input.dependsOnNodeIds ?? [],
      contract: ContractSpecSchema.parse(input.contract ?? {}),
      candidateCount: input.candidateCount ?? 3,
      spawnedCandidates: input.spawnedCandidates ?? 0,
      requireHumanApproval: input.requireHumanApproval ?? false,
      winningProposalId: null,
      adjudicationRationale: null,
      attemptCount: input.attemptCount ?? 0,
      maxAttempts: input.maxAttempts ?? 2,
      autoEscalated: input.autoEscalated ?? false,
      baseBranch: input.baseBranch ?? null,
      branchName: input.branchName ?? null,
      worktreePath: input.worktreePath ?? null,
      commitSha: input.commitSha ?? null,
      mergedIntoParent: input.mergedIntoParent ?? false,
      summary: input.summary ?? null,
      lastOracle: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
    });

    const row = this.db.prepare(`
      INSERT INTO frontier_nodes (
        id, run_id, parent_node_id, kind, status, title, prompt, depth, order_index,
        depends_on_json, contract_json, candidate_count, spawned_candidates,
        require_human_approval, winning_proposal_id, adjudication_rationale,
        attempt_count, max_attempts, auto_escalated, base_branch, branch_name,
        worktree_path, commit_sha, merged_into_parent, summary, last_oracle_json,
        created_at, updated_at, completed_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?
      )
      RETURNING *
    `).get(
      toSql(node.id), toSql(node.runId), toSql(node.parentNodeId), toSql(node.kind),
      toSql(node.status), toSql(node.title), toSql(node.prompt), toSql(node.depth), toSql(node.orderIndex),
      toSql(node.dependsOnNodeIds), toSql(node.contract), toSql(node.candidateCount), toSql(node.spawnedCandidates),
      toSql(node.requireHumanApproval), toSql(node.winningProposalId), toSql(node.adjudicationRationale),
      toSql(node.attemptCount), toSql(node.maxAttempts), toSql(node.autoEscalated),
      toSql(node.baseBranch), toSql(node.branchName),
      toSql(node.worktreePath), toSql(node.commitSha), toSql(node.mergedIntoParent),
      toSql(node.summary), toSql(node.lastOracle),
      toSql(node.createdAt), toSql(node.updatedAt), toSql(node.completedAt),
    )!;
    return rowToNode(row);
  }

  getNode(id: string): FrontierNode | null {
    const row = this.stmt("SELECT * FROM frontier_nodes WHERE id = ?").get(id);
    return row ? rowToNode(row) : null;
  }

  listNodes(runId: string): FrontierNode[] {
    return this.stmt("SELECT * FROM frontier_nodes WHERE run_id = ? ORDER BY depth ASC, order_index ASC, rowid ASC")
      .all(runId).map(rowToNode);
  }

  listChildNodes(runId: string, parentNodeId: string): FrontierNode[] {
    return this.db.prepare(
      "SELECT * FROM frontier_nodes WHERE run_id = ? AND parent_node_id = ? ORDER BY order_index ASC, rowid ASC",
    ).all(runId, parentNodeId).map(rowToNode);
  }

  updateNode(id: string, patch: FrontierNodePatch): FrontierNode {
    const current = this.getNode(id);
    if (!current) throw new Error(`Unknown frontier node id: ${id}`);
    const next = FrontierNodeSchema.parse({
      ...current,
      ...patch,
      id,
      runId: current.runId,
      contract: patch.contract ? ContractSpecSchema.parse({ ...current.contract, ...patch.contract }) : current.contract,
      createdAt: current.createdAt,
      updatedAt: now(),
    });

    const row = this.db.prepare(`
      UPDATE frontier_nodes SET
        parent_node_id = ?, kind = ?, status = ?, title = ?, prompt = ?, depth = ?, order_index = ?,
        depends_on_json = ?, contract_json = ?, candidate_count = ?, spawned_candidates = ?,
        require_human_approval = ?, winning_proposal_id = ?, adjudication_rationale = ?,
        attempt_count = ?, max_attempts = ?, auto_escalated = ?, base_branch = ?, branch_name = ?,
        worktree_path = ?, commit_sha = ?, merged_into_parent = ?, summary = ?, last_oracle_json = ?,
        updated_at = ?, completed_at = ?
      WHERE id = ?
      RETURNING *
    `).get(
      toSql(next.parentNodeId), toSql(next.kind), toSql(next.status), toSql(next.title),
      toSql(next.prompt), toSql(next.depth), toSql(next.orderIndex),
      toSql(next.dependsOnNodeIds), toSql(next.contract), toSql(next.candidateCount), toSql(next.spawnedCandidates),
      toSql(next.requireHumanApproval), toSql(next.winningProposalId), toSql(next.adjudicationRationale),
      toSql(next.attemptCount), toSql(next.maxAttempts), toSql(next.autoEscalated),
      toSql(next.baseBranch), toSql(next.branchName),
      toSql(next.worktreePath), toSql(next.commitSha), toSql(next.mergedIntoParent),
      toSql(next.summary), toSql(next.lastOracle),
      toSql(next.updatedAt), toSql(next.completedAt), id,
    )!;
    return rowToNode(row);
  }

  createProposal(runId: string, input: CreateNodeProposalInput): NodeProposal {
    const proposal = NodeProposalSchema.parse({
      id: input.id ?? randomUUID(),
      runId,
      nodeId: input.nodeId,
      memberId: input.memberId ?? null,
      cliType: input.cliType,
      lens: input.lens ?? null,
      title: input.title,
      summary: input.summary,
      contractSpec: input.contractSpec ?? null,
      verifyCommand: input.verifyCommand ?? null,
      couplingScore: input.couplingScore ?? null,
      proposedSlices: input.proposedSlices ?? [],
      changedFiles: input.changedFiles ?? [],
      diffSummary: input.diffSummary ?? null,
      worktreePath: input.worktreePath ?? null,
      branchName: input.branchName ?? null,
      commitSha: input.commitSha ?? null,
      oracleResult: input.oracleResult ?? null,
      judgeScore: input.judgeScore ?? null,
      judgeCritique: input.judgeCritique ?? null,
      status: input.status ?? "SUBMITTED",
      createdAt: now(),
    });

    const row = this.db.prepare(`
      INSERT INTO node_proposals (
        id, run_id, node_id, member_id, cli_type, lens, title, summary,
        contract_spec, verify_command, coupling_score, proposed_slices_json,
        changed_files_json, diff_summary, worktree_path, branch_name, commit_sha,
        oracle_result_json, judge_score, judge_critique, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *
    `).get(
      toSql(proposal.id), toSql(proposal.runId), toSql(proposal.nodeId), toSql(proposal.memberId),
      toSql(proposal.cliType), toSql(proposal.lens), toSql(proposal.title), toSql(proposal.summary),
      toSql(proposal.contractSpec), toSql(proposal.verifyCommand), toSql(proposal.couplingScore),
      toSql(proposal.proposedSlices), toSql(proposal.changedFiles), toSql(proposal.diffSummary),
      toSql(proposal.worktreePath), toSql(proposal.branchName), toSql(proposal.commitSha),
      toSql(proposal.oracleResult), toSql(proposal.judgeScore), toSql(proposal.judgeCritique),
      toSql(proposal.status), toSql(proposal.createdAt),
    )!;
    return rowToProposal(row);
  }

  getProposal(id: string): NodeProposal | null {
    const row = this.db.prepare("SELECT * FROM node_proposals WHERE id = ?").get(id);
    return row ? rowToProposal(row) : null;
  }

  listProposals(runId: string, nodeId?: string): NodeProposal[] {
    if (nodeId !== undefined) {
      return this.db.prepare("SELECT * FROM node_proposals WHERE run_id = ? AND node_id = ? ORDER BY rowid ASC")
        .all(runId, nodeId).map(rowToProposal);
    }
    return this.db.prepare("SELECT * FROM node_proposals WHERE run_id = ? ORDER BY rowid ASC")
      .all(runId).map(rowToProposal);
  }

  updateProposal(id: string, patch: NodeProposalPatch): NodeProposal {
    const current = this.getProposal(id);
    if (!current) throw new Error(`Unknown proposal id: ${id}`);
    const next = NodeProposalSchema.parse({
      ...current,
      ...patch,
      id,
      runId: current.runId,
      nodeId: current.nodeId,
      createdAt: current.createdAt,
    });

    const row = this.db.prepare(`
      UPDATE node_proposals SET
        member_id = ?, cli_type = ?, lens = ?, title = ?, summary = ?,
        contract_spec = ?, verify_command = ?, coupling_score = ?, proposed_slices_json = ?,
        changed_files_json = ?, diff_summary = ?, worktree_path = ?, branch_name = ?, commit_sha = ?,
        oracle_result_json = ?, judge_score = ?, judge_critique = ?, status = ?
      WHERE id = ?
      RETURNING *
    `).get(
      toSql(next.memberId), toSql(next.cliType), toSql(next.lens), toSql(next.title), toSql(next.summary),
      toSql(next.contractSpec), toSql(next.verifyCommand), toSql(next.couplingScore),
      toSql(next.proposedSlices), toSql(next.changedFiles), toSql(next.diffSummary),
      toSql(next.worktreePath), toSql(next.branchName), toSql(next.commitSha),
      toSql(next.oracleResult), toSql(next.judgeScore), toSql(next.judgeCritique),
      toSql(next.status), id,
    )!;
    return rowToProposal(row);
  }

  createFalsification(runId: string, input: CreateFalsificationInput): FalsificationEntry {
    const defaultRule = `Avoid "${input.hypothesis}" — falsified by: ${input.evidence.slice(0, 180)}`;
    const entry = FalsificationEntrySchema.parse({
      id: input.id ?? randomUUID(),
      runId,
      nodeId: input.nodeId ?? null,
      memberId: input.memberId ?? null,
      source: input.source,
      hypothesis: input.hypothesis,
      evidence: input.evidence,
      constraintRule: input.constraintRule?.trim() || defaultRule,
      createdAt: now(),
    });

    const row = this.db.prepare(`
      INSERT INTO falsification_entries (
        id, run_id, node_id, member_id, source, hypothesis, evidence, constraint_rule, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *
    `).get(
      toSql(entry.id), toSql(entry.runId), toSql(entry.nodeId), toSql(entry.memberId),
      toSql(entry.source), toSql(entry.hypothesis), toSql(entry.evidence),
      toSql(entry.constraintRule), toSql(entry.createdAt),
    )!;
    this.recomputeRunStats(runId);
    return rowToFalsification(row);
  }

  listFalsifications(runId: string): FalsificationEntry[] {
    return this.stmt("SELECT * FROM falsification_entries WHERE run_id = ? ORDER BY rowid ASC")
      .all(runId).map(rowToFalsification);
  }

  recomputeRunStats(runId: string): TeamRun {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Unknown run id: ${runId}`);
    const memberStats = this.stmt(`
      SELECT
        COUNT(*) AS totalMemberCount,
        COUNT(*) FILTER (WHERE status IN ('SPAWNING','ACTIVE','TOOL_ACTIVE','WAITING')) AS activeMemberCount,
        COUNT(*) FILTER (WHERE status = 'CIRCUIT_BROKEN') AS circuitBreakCount,
        COUNT(*) FILTER (WHERE hedged_from_member_id IS NOT NULL) AS hedgedPulseCount
      FROM run_members WHERE run_id = ?
    `).get(runId)!;
    const nodeStats = this.stmt(`
      SELECT
        COUNT(*) FILTER (WHERE status != 'SUPERSEDED') AS totalNodes,
        COUNT(*) FILTER (WHERE status = 'COMPLETED') AS completedNodes,
        COUNT(*) FILTER (WHERE status IN ('READY','RUNNING')) AS readyNodes,
        COUNT(*) FILTER (WHERE auto_escalated = 1) AS autoEscalationCount
      FROM frontier_nodes WHERE run_id = ?
    `).get(runId)!;
    const ledgerStats = this.stmt(`
      SELECT COUNT(*) AS falsificationCount FROM falsification_entries WHERE run_id = ?
    `).get(runId)!;

    const activeMemberCount = Number(memberStats.activeMemberCount ?? 0);
    const totalMemberCount = Number(memberStats.totalMemberCount ?? 0);
    const circuitBreakCount = Math.max(run.circuitBreakCount, Number(memberStats.circuitBreakCount ?? 0));
    const hedgedPulseCount = Math.max(run.hedgedPulseCount, Number(memberStats.hedgedPulseCount ?? 0));
    const totalNodes = Number(nodeStats.totalNodes ?? 0);
    const completedNodes = Number(nodeStats.completedNodes ?? 0);
    const readyNodes = Number(nodeStats.readyNodes ?? 0);
    const autoEscalationCount = Math.max(run.autoEscalationCount, Number(nodeStats.autoEscalationCount ?? 0));
    const falsificationCount = Number(ledgerStats.falsificationCount ?? 0);
    const peakConcurrentMembers = Math.max(run.peakConcurrentMembers, activeMemberCount);

    let progressPct = run.progressPct;
    let progressSource = run.progressSource ?? "auto";
    if (progressSource !== "explicit" && totalNodes > 0) {
      const computed = Math.min(99, Math.round((completedNodes * 100) / totalNodes));
      progressPct = run.status === "COMPLETED" ? 100 : Math.max(progressPct, computed);
      progressSource = "frontier";
    }

    return this.updateRun(runId, {
      activeMemberCount,
      totalMemberCount,
      peakConcurrentMembers,
      totalNodes,
      completedNodes,
      readyNodes,
      circuitBreakCount,
      autoEscalationCount,
      falsificationCount,
      hedgedPulseCount,
      progressPct,
      progressSource,
    });
  }

  createMember(runId: string, input: CreateMemberInput): RunMember {
    const timestamp = now();
    const member = RunMemberSchema.parse({
      id: input.id ?? randomUUID(),
      runId,
      nodeId: input.nodeId ?? null,
      pulseKind: input.pulseKind ?? null,
      lens: input.lens ?? null,
      externalMemberId: input.externalMemberId ?? null,
      parentMemberId: input.parentMemberId ?? null,
      name: input.name,
      role: input.role ?? "BUILDER",
      cliType: input.cliType ?? "generic",
      profileId: input.profileId ?? null,
      model: input.model ?? null,
      effort: input.effort ?? null,
      hedgedFromMemberId: input.hedgedFromMemberId ?? null,
      status: input.status ?? "SPAWNING",
      currentWork: input.currentWork ?? "",
      currentTool: input.currentTool ?? null,
      worktreePath: input.worktreePath ?? null,
      branchName: input.branchName ?? null,
      nativeSessionId: input.nativeSessionId ?? null,
      pid: input.pid ?? null,
      tokenUsage: { ...EMPTY_TOKEN_USAGE },
      turnCount: 0,
      toolCallCount: 0,
      errorCount: 0,
      repeatedErrorStreak: 0,
      circuitBreakReason: null,
      startedAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
    });

    const row = this.db.prepare(`
      INSERT INTO run_members (
        id, run_id, node_id, pulse_kind, lens, external_member_id, parent_member_id, pending_parent_external_id,
        name, role, cli_type, profile_id, model, effort, hedged_from_member_id, status, current_work, current_tool,
        worktree_path, branch_name, native_session_id, pid,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens,
        last_cumulative_input, last_cumulative_output, last_cumulative_cache_read,
        last_cumulative_cache_write, last_cumulative_total,
        turn_count, tool_call_count, error_count, repeated_error_streak, circuit_break_reason,
        started_at, updated_at, completed_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?
      )
      RETURNING *
    `).get(
      toSql(member.id), toSql(member.runId), toSql(member.nodeId), toSql(member.pulseKind), toSql(member.lens),
      toSql(member.externalMemberId), toSql(member.parentMemberId), toSql(input.pendingParentExternalId ?? null),
      toSql(member.name), toSql(member.role), toSql(member.cliType),
      toSql(member.profileId), toSql(member.model), toSql(member.effort), toSql(member.hedgedFromMemberId),
      toSql(member.status), toSql(member.currentWork), toSql(member.currentTool),
      toSql(member.worktreePath), toSql(member.branchName), toSql(member.nativeSessionId), toSql(member.pid),
      0, 0, 0, 0, 0,
      0, 0, 0, 0, 0,
      0, 0, 0, 0, null,
      toSql(member.startedAt), toSql(member.updatedAt), toSql(member.completedAt),
    )!;
    return stripInternal(rowToMemberInternal(row));
  }

  getMember(id: string): RunMember | null {
    const internal = this.getMemberInternal(id);
    return internal ? stripInternal(internal) : null;
  }

  getMemberInternal(id: string): MemberInternal | null {
    const row = this.stmt("SELECT * FROM run_members WHERE id = ?").get(id);
    return row ? rowToMemberInternal(row) : null;
  }

  getMemberByExternalId(runId: string, externalMemberId: string): RunMember | null {
    const row = this.db.prepare(
      "SELECT * FROM run_members WHERE run_id = ? AND external_member_id = ?",
    ).get(runId, externalMemberId);
    return row ? stripInternal(rowToMemberInternal(row)) : null;
  }

  getMemberByNativeSessionId(runId: string, nativeSessionId: string): RunMember | null {
    const row = this.db.prepare(
      "SELECT * FROM run_members WHERE run_id = ? AND native_session_id = ?",
    ).get(runId, nativeSessionId);
    return row ? stripInternal(rowToMemberInternal(row)) : null;
  }

  getMemberByName(runId: string, name: string): RunMember | null {
    const row = this.db.prepare(
      "SELECT * FROM run_members WHERE run_id = ? AND name = ? ORDER BY rowid ASC LIMIT 1",
    ).get(runId, name);
    return row ? stripInternal(rowToMemberInternal(row)) : null;
  }

  listMembers(runId: string, nodeId?: string): RunMember[] {
    if (nodeId !== undefined) {
      return this.stmt("SELECT * FROM run_members WHERE run_id = ? AND node_id = ? ORDER BY rowid ASC")
        .all(runId, nodeId)
        .map(row => stripInternal(rowToMemberInternal(row)));
    }
    return this.stmt("SELECT * FROM run_members WHERE run_id = ? ORDER BY rowid ASC")
      .all(runId)
      .map(row => stripInternal(rowToMemberInternal(row)));
  }

  listActiveMembersWithPid(): RunMember[] {
    const placeholders = ACTIVE_MEMBER_STATUSES.map(() => "?").join(", ");
    return this.db.prepare(
      `SELECT * FROM run_members WHERE pid IS NOT NULL AND status IN (${placeholders}) ORDER BY rowid ASC`,
    ).all(...ACTIVE_MEMBER_STATUSES).map(row => stripInternal(rowToMemberInternal(row)));
  }

  listPendingChildren(runId: string, parentExternalId: string): RunMember[] {
    return this.db.prepare(
      "SELECT * FROM run_members WHERE run_id = ? AND pending_parent_external_id = ? ORDER BY rowid ASC",
    ).all(runId, parentExternalId).map(row => stripInternal(rowToMemberInternal(row)));
  }

  updateMember(id: string, patch: MemberPatch): RunMember {
    const current = this.getMemberInternal(id);
    if (!current) throw new Error(`Unknown member id: ${id}`);
    const {
      pendingParentExternalId: currentPending,
      lastCumulative: currentCumulative,
      ...currentMember
    } = current;
    const nextPending = patch.pendingParentExternalId !== undefined
      ? patch.pendingParentExternalId
      : currentPending;
    const nextCumulative = patch.lastCumulative
      ? TokenUsageSchema.parse(patch.lastCumulative)
      : currentCumulative;
    const next = RunMemberSchema.parse({
      ...currentMember,
      ...patch,
      id,
      runId: currentMember.runId,
      startedAt: currentMember.startedAt,
      updatedAt: now(),
      tokenUsage: patch.tokenUsage ?? currentMember.tokenUsage,
    });

    const row = this.db.prepare(`
      UPDATE run_members SET
        node_id = ?, pulse_kind = ?, lens = ?,
        external_member_id = ?, parent_member_id = ?, pending_parent_external_id = ?,
        name = ?, role = ?, cli_type = ?, profile_id = ?, model = ?, effort = ?, hedged_from_member_id = ?, status = ?,
        current_work = ?, current_tool = ?, worktree_path = ?, branch_name = ?,
        native_session_id = ?, pid = ?,
        input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?, total_tokens = ?,
        last_cumulative_input = ?, last_cumulative_output = ?, last_cumulative_cache_read = ?,
        last_cumulative_cache_write = ?, last_cumulative_total = ?,
        turn_count = ?, tool_call_count = ?, error_count = ?,
        repeated_error_streak = ?, circuit_break_reason = ?,
        updated_at = ?, completed_at = ?
      WHERE id = ?
      RETURNING *
    `).get(
      toSql(next.nodeId), toSql(next.pulseKind), toSql(next.lens),
      toSql(next.externalMemberId), toSql(next.parentMemberId), toSql(nextPending),
      toSql(next.name), toSql(next.role), toSql(next.cliType),
      toSql(next.profileId), toSql(next.model), toSql(next.effort), toSql(next.hedgedFromMemberId), toSql(next.status),
      toSql(next.currentWork), toSql(next.currentTool), toSql(next.worktreePath), toSql(next.branchName),
      toSql(next.nativeSessionId), toSql(next.pid),
      toSql(next.tokenUsage.inputTokens), toSql(next.tokenUsage.outputTokens),
      toSql(next.tokenUsage.cacheReadTokens), toSql(next.tokenUsage.cacheWriteTokens), toSql(next.tokenUsage.totalTokens),
      toSql(nextCumulative.inputTokens), toSql(nextCumulative.outputTokens),
      toSql(nextCumulative.cacheReadTokens), toSql(nextCumulative.cacheWriteTokens), toSql(nextCumulative.totalTokens),
      toSql(next.turnCount), toSql(next.toolCallCount), toSql(next.errorCount),
      toSql(next.repeatedErrorStreak), toSql(next.circuitBreakReason),
      toSql(next.updatedAt), toSql(next.completedAt), id,
    )!;
    return stripInternal(rowToMemberInternal(row));
  }

  deleteMember(id: string): boolean {
    return this.db.prepare("DELETE FROM run_members WHERE id = ?").run(id).changes !== 0;
  }

  recordEvent(input: Omit<RunEventRecord, "id" | "createdAt">): RunEventRecord {
    const event = RunEventRecordSchema.parse({
      ...input,
      id: randomUUID(),
      createdAt: now(),
    });
    const row = this.stmt(`
      INSERT INTO run_events (
        id, run_id, node_id, member_id, kind, summary, current_work, tool_name,
        decision_action, token_delta_json, duration_ms, span_start_at, detail, error_text, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *
    `).get(
      toSql(event.id), toSql(event.runId), toSql(event.nodeId ?? null), toSql(event.memberId),
      toSql(event.kind), toSql(event.summary), toSql(event.currentWork), toSql(event.toolName),
      toSql(event.decisionAction), toSql(event.tokenDelta), toSql(event.durationMs),
      toSql(event.spanStartAt ?? null), toSql(event.detail ?? null), toSql(event.errorText ?? null),
      toSql(event.createdAt),
    )!;
    return rowToEvent(row);
  }

  listEvents(runId: string, memberId?: string, limit?: number): RunEventRecord[] {
    const sql = memberId === undefined
      ? "SELECT * FROM run_events WHERE run_id = ?"
      : "SELECT * FROM run_events WHERE run_id = ? AND member_id = ?";
    const params = memberId === undefined ? [runId] : [runId, memberId];
    if (limit !== undefined && limit > 0) {
      return this.stmt(sql + " ORDER BY rowid DESC LIMIT ?")
        .all(...params, limit).reverse().map(rowToEvent);
    }
    return this.stmt(sql + " ORDER BY rowid ASC").all(...params).map(rowToEvent);
  }

  countOracleEvents(runId: string): { oraclePassCount: number; oracleFailCount: number } {
    const row = this.stmt(`
      SELECT
        COUNT(*) FILTER (WHERE kind = 'oracle_verified') AS oraclePassCount,
        COUNT(*) FILTER (WHERE kind = 'oracle_failed') AS oracleFailCount
      FROM run_events
      WHERE run_id = ? AND kind IN ('oracle_verified', 'oracle_failed')
    `).get(runId)!;
    return {
      oraclePassCount: Number(row.oraclePassCount),
      oracleFailCount: Number(row.oracleFailCount),
    };
  }

  upsertCapabilityStat(
    input: Omit<ModelCapabilityStat, "updatedAt"> & { updatedAt?: string },
  ): ModelCapabilityStat {
    const stat = ModelCapabilityStatSchema.parse({
      ...input,
      updatedAt: input.updatedAt ?? now(),
    });
    const row = this.db.prepare(`
      INSERT INTO model_capability_stats (
        profile_id, domain, cli_type, model, effort,
        alpha, beta, pass_rate, median_duration_ms,
        timeout_count, sample_count, last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(profile_id, domain) DO UPDATE SET
        cli_type = excluded.cli_type,
        model = excluded.model,
        effort = excluded.effort,
        alpha = excluded.alpha,
        beta = excluded.beta,
        pass_rate = excluded.pass_rate,
        median_duration_ms = excluded.median_duration_ms,
        timeout_count = excluded.timeout_count,
        sample_count = excluded.sample_count,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
      RETURNING *
    `).get(
      toSql(stat.profileId),
      toSql(stat.domain),
      toSql(stat.cliType),
      toSql(stat.model),
      toSql(stat.effort),
      toSql(stat.alpha),
      toSql(stat.beta),
      toSql(stat.passRate),
      toSql(stat.medianDurationMs),
      toSql(stat.timeoutCount),
      toSql(stat.sampleCount),
      toSql(stat.lastError ?? null),
      toSql(stat.updatedAt),
    )!;
    return rowToCapabilityStat(row);
  }

  getCapabilityStat(profileId: string, domain: CapabilityDomain): ModelCapabilityStat | null {
    const row = this.db.prepare(
      "SELECT * FROM model_capability_stats WHERE profile_id = ? AND domain = ?",
    ).get(profileId, domain);
    return row ? rowToCapabilityStat(row) : null;
  }

  listCapabilityStats(profileId?: string): ModelCapabilityStat[] {
    if (profileId !== undefined) {
      return this.db.prepare(
        "SELECT * FROM model_capability_stats WHERE profile_id = ? ORDER BY domain ASC",
      ).all(profileId).map(rowToCapabilityStat);
    }
    return this.db.prepare(
      "SELECT * FROM model_capability_stats ORDER BY profile_id ASC, domain ASC",
    ).all().map(rowToCapabilityStat);
  }

  recordPulseCapabilityOutcome(input: {
    profile: AgentProfile;
    domain: CapabilityDomain;
    passed: boolean;
    durationMs: number;
    timedOut?: boolean;
    errorText?: string | null;
  }): ModelCapabilityStat {
    const existing = this.getCapabilityStat(input.profile.id, input.domain);
    const baseAlpha = existing?.alpha ?? 2.0;
    const baseBeta = existing?.beta ?? 1.0;
    const nextAlpha = baseAlpha + (input.passed ? 1.0 : 0.0);
    const nextBeta = baseBeta + (input.passed ? 0.0 : input.timedOut ? 1.5 : 1.0);
    const passRate = Math.min(1, Math.max(0, nextAlpha / (nextAlpha + nextBeta)));

    const clampedDuration = Math.max(200, Math.round(input.durationMs));
    const prevSamples = existing?.sampleCount ?? 0;
    const medianDurationMs = prevSamples === 0
      ? clampedDuration
      : Math.round(0.65 * (existing?.medianDurationMs ?? 30_000) + 0.35 * clampedDuration);

    return this.upsertCapabilityStat({
      profileId: input.profile.id,
      domain: input.domain,
      cliType: input.profile.cliType,
      model: input.profile.model?.trim() || "default",
      effort: input.profile.effort ?? "medium",
      alpha: nextAlpha,
      beta: nextBeta,
      passRate,
      medianDurationMs,
      timeoutCount: (existing?.timeoutCount ?? 0) + (input.timedOut ? 1 : 0),
      sampleCount: prevSamples + 1,
      lastError: input.passed ? null : (input.errorText?.slice(0, 300) ?? existing?.lastError ?? null),
    });
  }

  reconcileStaleProcesses(isPidAlive: (pid: number) => boolean = defaultIsPidAlive): {
    terminatedMembers: RunMember[];
    failedRuns: TeamRun[];
  } {
    return this.transaction(() => {
      const terminatedMembers: RunMember[] = [];
      const failedRuns: TeamRun[] = [];
      const affectedRunIds = new Set<string>();
      const timestamp = now();

      for (const member of this.listActiveMembersWithPid()) {
        if (member.pid != null && !isPidAlive(member.pid)) {
          const updated = this.updateMember(member.id, {
            status: "TERMINATED",
            pid: null,
            currentTool: null,
            completedAt: member.completedAt ?? timestamp,
          });
          terminatedMembers.push(updated);
          affectedRunIds.add(member.runId);
        }
      }

      // A clean shutdown disposes the scheduler before reaping PTYs. Those
      // members already have null PIDs, so the dead-process scan misses them.
      const interrupted = this.stmt(`
        SELECT id FROM team_runs r
        WHERE status = 'RUNNING' AND external_run_id IS NULL AND root_node_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM run_members WHERE run_id = r.id AND pulse_kind IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM run_members WHERE run_id = r.id
            AND (pid IS NOT NULL OR status IN ('SPAWNING','ACTIVE','TOOL_ACTIVE','WAITING')))
      `).all();
      for (const row of interrupted) affectedRunIds.add(String(row.id));

      for (const runId of affectedRunIds) {
        const statsRun = this.recomputeRunStats(runId);
        if (statsRun.status === "RUNNING" && statsRun.activeMemberCount === 0) {
          const summary = "Run interrupted before completion. No active local pulses remained at daemon startup. Review the worktree diffs before starting a new run.";
          const failed = this.updateRun(runId, {
            status: "FAILED",
            completedAt: statsRun.completedAt ?? timestamp,
            summary: statsRun.summary ? `${summary}\n${statsRun.summary}` : summary,
          });
          this.recordEvent({
            runId, nodeId: statsRun.rootNodeId, memberId: null, kind: "run_fail",
            summary, currentWork: null, toolName: null, decisionAction: "deny",
            tokenDelta: null, durationMs: null,
          });
          failedRuns.push(failed);
        }
      }

      return { terminatedMembers, failedRuns };
    });
  }
}
