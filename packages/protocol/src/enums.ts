import { z } from "zod";

export const DEFAULT_DAEMON_PORT = 4318;
export const DEFAULT_SWARM_DIR_NAME = ".swarm-it";
export const DEFAULT_SQLITE_FILENAME = "local.sqlite";
export const DEFAULT_DAEMON_STATE_FILENAME = "daemon.json";

export const DEFAULT_EXPLORATION_LENSES = [
  "Contract-First & Low-Coupling",
  "Throughput & Performance-First",
  "Minimal-Surface Pragmatic Spike",
  "Fault-Tolerant & Edge-Hardened",
] as const;

export const CliTypeSchema = z.enum(["codex", "agy", "dsh", "pi", "generic"]);
export type CliType = z.infer<typeof CliTypeSchema>;

export const ReasoningEffortSchema = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const CapabilityDomainSchema = z.enum([
  "frontend-ui",
  "backend-systems",
  "repo-debug",
  "architecture",
  "verification",
  "general",
]);
export type CapabilityDomain = z.infer<typeof CapabilityDomainSchema>;

export const GateZeroActionSchema = z.enum([
  "SINGLE_DIRECT",
  "TEAM_AND",
  "TEAM_OR",
]);
export type GateZeroAction = z.infer<typeof GateZeroActionSchema>;

export const RunModeSchema = z.enum([
  "EXPLORE_OR",
  "FISSION_AND",
  "DIRECT_LEAF",
]);
export type RunMode = z.infer<typeof RunModeSchema>;

export const RunStatusSchema = z.enum([
  "QUEUED",
  "RUNNING",
  "AWAITING_HUMAN",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const FrontierNodeKindSchema = z.enum(["OR", "AND", "LEAF"]);
export type FrontierNodeKind = z.infer<typeof FrontierNodeKindSchema>;

export const FrontierNodeStatusSchema = z.enum([
  "PENDING",
  "READY",
  "RUNNING",
  "AWAITING_ADJUDICATION",
  "INTEGRATING",
  "COMPLETED",
  "FAILED",
  "SUPERSEDED",
]);
export type FrontierNodeStatus = z.infer<typeof FrontierNodeStatusSchema>;

export const PulseKindSchema = z.enum([
  "EXPLORE",
  "ADJUDICATE",
  "FISSION",
  "IMPLEMENT",
  "INTEGRATE",
]);
export type PulseKind = z.infer<typeof PulseKindSchema>;

export const MemberRoleSchema = z.enum([
  "EXPLORER",
  "JUDGE",
  "ARCHITECT",
  "BUILDER",
  "INTEGRATOR",
  "LEAD",
  "WORKER",
  "SCOUT",
  "REVIEWER",
]);
export type MemberRole = z.infer<typeof MemberRoleSchema>;

export const MemberStatusSchema = z.enum([
  "SPAWNING",
  "ACTIVE",
  "TOOL_ACTIVE",
  "WAITING",
  "COMPLETED",
  "FAILED",
  "CIRCUIT_BROKEN",
  "TERMINATED",
]);
export type MemberStatus = z.infer<typeof MemberStatusSchema>;

export const ProposalStatusSchema = z.enum([
  "SUBMITTED",
  "SELECTED",
  "REJECTED",
]);
export type ProposalStatus = z.infer<typeof ProposalStatusSchema>;

export const FalsificationSourceSchema = z.enum([
  "ORACLE_FAILURE",
  "CIRCUIT_BREAKER",
  "OR_REJECTION",
  "MERGE_CONFLICT",
  "SCOPE_VIOLATION",
  "AGENT_REPORT",
]);
export type FalsificationSource = z.infer<typeof FalsificationSourceSchema>;

export const WebhookDecisionActionSchema = z.enum([
  "allow",
  "block",
  "deny",
  "continue",
]);
export type WebhookDecisionAction = z.infer<typeof WebhookDecisionActionSchema>;

export const RunEventKindSchema = z.enum([
  "run_start",
  "run_update",
  "run_complete",
  "run_fail",
  "node_created",
  "node_updated",
  "proposal_submitted",
  "node_adjudicated",
  "node_fissioned",
  "node_escalated",
  "oracle_verified",
  "oracle_failed",
  "hedged_spawn",
  "circuit_broken",
  "falsification_recorded",
  "member_spawn",
  "member_update",
  "turn_start",
  "pre_tool_use",
  "post_tool_use",
  "progress",
  "token_usage",
  "stop",
  "session_end",
  "interrupt",
]);
export type RunEventKind = z.infer<typeof RunEventKindSchema>;

export const ProgressSourceSchema = z.enum(["auto", "frontier", "explicit"]);
export type ProgressSource = z.infer<typeof ProgressSourceSchema>;

export const TokenUsageModeSchema = z.enum(["delta", "cumulative"]);
export type TokenUsageMode = z.infer<typeof TokenUsageModeSchema>;
