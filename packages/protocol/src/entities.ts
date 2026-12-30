import { z } from "zod";
import {
  CapabilityDomainSchema,
  CliTypeSchema,
  FalsificationSourceSchema,
  FrontierNodeKindSchema,
  FrontierNodeStatusSchema,
  GateZeroActionSchema,
  MemberRoleSchema,
  MemberStatusSchema,
  ProgressSourceSchema,
  ProposalStatusSchema,
  PulseKindSchema,
  ReasoningEffortSchema,
  RunEventKindSchema,
  RunModeSchema,
  RunStatusSchema,
  WebhookDecisionActionSchema,
} from "./enums.js";

export const AgentProfileSchema = z.object({
  id: z.string().trim().min(1),
  cliType: CliTypeSchema,
  model: z.string().trim().min(1).nullish(),
  effort: ReasoningEffortSchema.nullish(),
  label: z.string().trim().min(1).optional(),
  enabled: z.boolean().default(true),
  costWeight: z.number().min(0.1).max(20).default(1),
});
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

export const ModelCapabilityStatSchema = z.object({
  profileId: z.string(),
  cliType: CliTypeSchema,
  model: z.string().default("default"),
  effort: ReasoningEffortSchema.default("medium"),
  domain: CapabilityDomainSchema,
  alpha: z.number().min(0.01).default(2),
  beta: z.number().min(0.01).default(1),
  passRate: z.number().min(0).max(1).default(0.67),
  medianDurationMs: z.number().min(100).default(30000),
  timeoutCount: z.number().int().min(0).default(0),
  sampleCount: z.number().int().min(0).default(0),
  lastError: z.string().nullish(),
  updatedAt: z.string(),
});
export type ModelCapabilityStat = z.infer<typeof ModelCapabilityStatSchema>;

export const GateZeroDecisionSchema = z.object({
  action: GateZeroActionSchema,
  estimatedWorkSec: z.number().min(0),
  estimatedSetupSec: z.number().min(0),
  repoFileCount: z.number().int().min(0),
  repoLoc: z.number().int().min(0),
  detectedDomains: z.array(CapabilityDomainSchema).default([]),
  reason: z.string(),
});
export type GateZeroDecision = z.infer<typeof GateZeroDecisionSchema>;

export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  cacheReadTokens: z.number().int().min(0).default(0),
  cacheWriteTokens: z.number().int().min(0).default(0),
  totalTokens: z.number().int().min(0).default(0),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const ContractSpecSchema = z.object({
  interfaceSpec: z.string().nullish(),
  allowedPaths: z.array(z.string()).default([]),
  forbiddenPaths: z.array(z.string()).default([]),
  verifyCommand: z.string().nullish(),
  domain: CapabilityDomainSchema.nullish(),
  preferredEffort: ReasoningEffortSchema.nullish(),
  readOnly: z.boolean().default(false),
  maxToolCalls: z.number().int().min(1).max(500).default(30),
  maxErrorStreak: z.number().int().min(1).max(50).default(4),
});
export type ContractSpec = z.infer<typeof ContractSpecSchema>;

export const OracleResultSchema = z.object({
  passed: z.boolean(),
  command: z.string().nullish(),
  exitCode: z.number().int(),
  output: z.string().default(""),
  violatedPaths: z.array(z.string()).default([]),
  durationMs: z.number().min(0).default(0),
  verifiedAt: z.string(),
});
export type OracleResult = z.infer<typeof OracleResultSchema>;

export const ProposedSliceSchema = z.object({
  key: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1),
  prompt: z.string().trim().min(1),
  allowedPaths: z.array(z.string()).default([]),
  forbiddenPaths: z.array(z.string()).default([]),
  verifyCommand: z.string().nullish(),
  interfaceSpec: z.string().nullish(),
  domain: CapabilityDomainSchema.nullish(),
  effort: ReasoningEffortSchema.nullish(),
  dependsOn: z.array(z.string()).default([]),
});
export type ProposedSlice = z.infer<typeof ProposedSliceSchema>;

export const FrontierNodeSchema = z.object({
  id: z.string(),
  runId: z.string(),
  parentNodeId: z.string().nullish(),
  kind: FrontierNodeKindSchema,
  status: FrontierNodeStatusSchema,
  title: z.string(),
  prompt: z.string(),
  depth: z.number().int().min(0).default(0),
  orderIndex: z.number().int().min(0).default(0),
  dependsOnNodeIds: z.array(z.string()).default([]),
  contract: ContractSpecSchema.default({}),
  candidateCount: z.number().int().min(1).max(12).default(3),
  spawnedCandidates: z.number().int().min(0).default(0),
  requireHumanApproval: z.boolean().default(false),
  winningProposalId: z.string().nullish(),
  adjudicationRationale: z.string().nullish(),
  attemptCount: z.number().int().min(0).default(0),
  maxAttempts: z.number().int().min(1).max(10).default(2),
  autoEscalated: z.boolean().default(false),
  baseBranch: z.string().nullish(),
  branchName: z.string().nullish(),
  worktreePath: z.string().nullish(),
  commitSha: z.string().nullish(),
  mergedIntoParent: z.boolean().default(false),
  summary: z.string().nullish(),
  lastOracle: OracleResultSchema.nullish(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullish(),
});
export type FrontierNode = z.infer<typeof FrontierNodeSchema>;

export const NodeProposalSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string(),
  memberId: z.string().nullish(),
  cliType: CliTypeSchema,
  lens: z.string().nullish(),
  title: z.string(),
  summary: z.string(),
  contractSpec: z.string().nullish(),
  verifyCommand: z.string().nullish(),
  couplingScore: z.number().min(0).max(10).nullish(),
  proposedSlices: z.array(ProposedSliceSchema).default([]),
  changedFiles: z.array(z.string()).default([]),
  diffSummary: z.string().nullish(),
  worktreePath: z.string().nullish(),
  branchName: z.string().nullish(),
  commitSha: z.string().nullish(),
  oracleResult: OracleResultSchema.nullish(),
  judgeScore: z.number().min(0).max(100).nullish(),
  judgeCritique: z.string().nullish(),
  status: ProposalStatusSchema.default("SUBMITTED"),
  createdAt: z.string(),
});
export type NodeProposal = z.infer<typeof NodeProposalSchema>;

export const FalsificationEntrySchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string().nullish(),
  memberId: z.string().nullish(),
  source: FalsificationSourceSchema,
  hypothesis: z.string(),
  evidence: z.string(),
  constraintRule: z.string(),
  createdAt: z.string(),
});
export type FalsificationEntry = z.infer<typeof FalsificationEntrySchema>;

export const TeamRunSchema = z.object({
  id: z.string(),
  externalRunId: z.string().nullish(),
  title: z.string(),
  requirement: z.string(),
  repoPath: z.string().nullish(),
  baseBranch: z.string().default("main"),
  integrationBranch: z.string().nullish(),
  cliType: CliTypeSchema,
  workerClis: z.array(CliTypeSchema).default([]),
  profiles: z.array(AgentProfileSchema).default([]),
  gateZeroDecision: GateZeroDecisionSchema.nullish(),
  enableHedging: z.boolean().default(true),
  mode: RunModeSchema.default("EXPLORE_OR"),
  maxConcurrency: z.number().int().min(1).max(32).default(4),
  candidateCount: z.number().int().min(1).max(12).default(3),
  verifyCommand: z.string().nullish(),
  requireHumanApproval: z.boolean().default(false),
  rootNodeId: z.string().nullish(),
  status: RunStatusSchema,
  progressPct: z.number().min(0).max(100),
  progressSource: ProgressSourceSchema.optional(),
  totalNodes: z.number().int().min(0).default(0),
  completedNodes: z.number().int().min(0).default(0),
  readyNodes: z.number().int().min(0).default(0),
  activeMemberCount: z.number().int().min(0).default(0),
  totalMemberCount: z.number().int().min(0).default(0),
  peakConcurrentMembers: z.number().int().min(0).default(0),
  circuitBreakCount: z.number().int().min(0).default(0),
  autoEscalationCount: z.number().int().min(0).default(0),
  falsificationCount: z.number().int().min(0).default(0),
  hedgedPulseCount: z.number().int().min(0).default(0),
  tokenUsage: TokenUsageSchema,
  setupDurationMs: z.number().min(0).nullish(),
  parallelDurationMs: z.number().min(0).nullish(),
  summary: z.string().nullish(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullish(),
});
export type TeamRun = z.infer<typeof TeamRunSchema>;

export const RunMemberSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string().nullish(),
  pulseKind: PulseKindSchema.nullish(),
  lens: z.string().nullish(),
  externalMemberId: z.string().nullish(),
  parentMemberId: z.string().nullish(),
  name: z.string(),
  role: MemberRoleSchema,
  cliType: CliTypeSchema,
  profileId: z.string().nullish(),
  model: z.string().nullish(),
  effort: ReasoningEffortSchema.nullish(),
  hedgedFromMemberId: z.string().nullish(),
  status: MemberStatusSchema,
  currentWork: z.string(),
  currentTool: z.string().nullish(),
  worktreePath: z.string().nullish(),
  branchName: z.string().nullish(),
  nativeSessionId: z.string().nullish(),
  pid: z.number().int().min(1).nullish(),
  tokenUsage: TokenUsageSchema,
  turnCount: z.number().int().min(0).default(0),
  toolCallCount: z.number().int().min(0).default(0),
  errorCount: z.number().int().min(0).default(0),
  repeatedErrorStreak: z.number().int().min(0).default(0),
  circuitBreakReason: z.string().nullish(),
  startedAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullish(),
});
export type RunMember = z.infer<typeof RunMemberSchema>;

export const RunEventRecordSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string().nullish(),
  memberId: z.string().nullish(),
  kind: RunEventKindSchema,
  summary: z.string(),
  currentWork: z.string().nullish(),
  toolName: z.string().nullish(),
  decisionAction: WebhookDecisionActionSchema.nullish(),
  tokenDelta: TokenUsageSchema.nullish(),
  durationMs: z.number().min(0).nullish(),
  spanStartAt: z.string().nullish(),
  detail: z.string().nullish(),
  errorText: z.string().nullish(),
  createdAt: z.string(),
});
export type RunEventRecord = z.infer<typeof RunEventRecordSchema>;

export const RunInsightRecommendationSchema = z.object({
  id: z.string(),
  severity: z.enum(["info", "warn"]),
  title: z.string(),
  detail: z.string(),
});
export type RunInsightRecommendation = z.infer<typeof RunInsightRecommendationSchema>;

export const RunInsightsSchema = z.object({
  runId: z.string(),
  peakConcurrentMembers: z.number().int().min(0),
  readyFrontierWidth: z.number().int().min(0).default(0),
  orNodeCount: z.number().int().min(0).default(0),
  andNodeCount: z.number().int().min(0).default(0),
  leafNodeCount: z.number().int().min(0).default(0),
  oraclePassCount: z.number().int().min(0).default(0),
  oracleFailCount: z.number().int().min(0).default(0),
  circuitBreakCount: z.number().int().min(0).default(0),
  autoEscalationCount: z.number().int().min(0).default(0),
  falsificationPrunedCount: z.number().int().min(0).default(0),
  hedgedPulseCount: z.number().int().min(0).default(0),
  avgTokensPerCompletedNode: z.number().min(0).default(0),
  cacheHitRatio: z.number().min(0).max(1),
  outputToInputRatio: z.number().min(0),
  errorRate: z.number().min(0),
  setupSharePct: z.number().min(0).max(100),
  recommendations: z.array(RunInsightRecommendationSchema),
});
export type RunInsights = z.infer<typeof RunInsightsSchema>;

export const WorktreeFileChangeSchema = z.object({
  path: z.string(),
  status: z.string(),
});
export type WorktreeFileChange = z.infer<typeof WorktreeFileChangeSchema>;

export const WorktreeDiffSchema = z.object({
  memberId: z.string(),
  branchName: z.string(),
  baseBranch: z.string(),
  files: z.array(WorktreeFileChangeSchema),
  unifiedDiff: z.string(),
  aheadCommits: z.number(),
});
export type WorktreeDiff = z.infer<typeof WorktreeDiffSchema>;
