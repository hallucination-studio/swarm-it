import { z } from "zod";
import {
  CapabilityDomainSchema,
  CliTypeSchema,
  FalsificationSourceSchema,
  ReasoningEffortSchema,
  RunModeSchema,
} from "./enums.js";
import {
  AgentProfileSchema,
  FalsificationEntrySchema,
  FrontierNodeSchema,
  ModelCapabilityStatSchema,
  NodeProposalSchema,
  OracleResultSchema,
  ProposedSliceSchema,
  RunEventRecordSchema,
  RunInsightsSchema,
  RunMemberSchema,
  TeamRunSchema,
  WorktreeDiffSchema,
} from "./entities.js";

export const CreateRunRequestSchema = z.object({
  requirement: z.string().trim().min(1),
  title: z.string().min(1).optional(),
  repoPath: z.string().min(1).optional(),
  baseBranch: z.string().min(1).optional(),
  cliType: CliTypeSchema.optional(),
  workerClis: z.array(CliTypeSchema).optional(),
  profiles: z.array(AgentProfileSchema).optional(),
  enableGateZero: z.boolean().optional(),
  enableHedging: z.boolean().optional(),
  mode: RunModeSchema.optional(),
  maxConcurrency: z.number().int().min(1).max(32).optional(),
  candidateCount: z.number().int().min(1).max(12).optional(),
  verifyCommand: z.string().min(1).optional(),
  requireHumanApproval: z.boolean().optional(),
  maxToolCallsPerPulse: z.number().int().min(1).max(500).optional(),
  autoLaunch: z.boolean().optional(),
});
export type CreateRunRequest = z.infer<typeof CreateRunRequestSchema>;

export const CreateRunResponseSchema = z.object({
  run: TeamRunSchema,
  rootNode: FrontierNodeSchema,
  leadMember: RunMemberSchema.nullish(),
  launchCommand: z.string().optional(),
});
export type CreateRunResponse = z.infer<typeof CreateRunResponseSchema>;

export const RunDetailResponseSchema = z.object({
  run: TeamRunSchema,
  nodes: z.array(FrontierNodeSchema),
  proposals: z.array(NodeProposalSchema),
  ledger: z.array(FalsificationEntrySchema),
  members: z.array(RunMemberSchema),
  events: z.array(RunEventRecordSchema),
  insights: RunInsightsSchema,
});
export type RunDetailResponse = z.infer<typeof RunDetailResponseSchema>;

export const SubmitProposalRequestSchema = z.object({
  memberId: z.string().nullish(),
  cliType: CliTypeSchema.optional(),
  lens: z.string().nullish(),
  title: z.string().trim().min(1),
  summary: z.string().trim().min(1),
  contractSpec: z.string().nullish(),
  verifyCommand: z.string().nullish(),
  couplingScore: z.number().min(0).max(10).nullish(),
  proposedSlices: z.array(ProposedSliceSchema).default([]),
});
export type SubmitProposalRequest = z.infer<typeof SubmitProposalRequestSchema>;

export const SubmitProposalResponseSchema = z.object({
  proposal: NodeProposalSchema,
  node: FrontierNodeSchema,
  fastTrackedWinner: z.boolean().default(false),
});
export type SubmitProposalResponse = z.infer<typeof SubmitProposalResponseSchema>;

export const ProposalCritiqueInputSchema = z.object({
  proposalId: z.string(),
  score: z.number().min(0).max(100),
  critique: z.string().optional(),
});
export type ProposalCritiqueInput = z.infer<typeof ProposalCritiqueInputSchema>;

export const AdjudicateNodeRequestSchema = z.object({
  memberId: z.string().nullish(),
  winningProposalId: z.string().trim().min(1),
  rationale: z.string().trim().min(1),
  contractSpec: z.string().nullish(),
  verifyCommand: z.string().nullish(),
  slices: z.array(ProposedSliceSchema).optional(),
  critiques: z.array(ProposalCritiqueInputSchema).default([]),
});
export type AdjudicateNodeRequest = z.infer<typeof AdjudicateNodeRequestSchema>;

export const AdjudicateNodeResponseSchema = z.object({
  node: FrontierNodeSchema,
  winningProposal: NodeProposalSchema,
  spawnedChildren: z.array(FrontierNodeSchema),
  recordedLedger: z.array(FalsificationEntrySchema),
});
export type AdjudicateNodeResponse = z.infer<typeof AdjudicateNodeResponseSchema>;

export const FissionNodeRequestSchema = z.object({
  memberId: z.string().nullish(),
  interfaceSpec: z.string().nullish(),
  verifyCommand: z.string().nullish(),
  slices: z.array(ProposedSliceSchema).min(1),
});
export type FissionNodeRequest = z.infer<typeof FissionNodeRequestSchema>;

export const FissionNodeResponseSchema = z.object({
  parentNode: FrontierNodeSchema,
  children: z.array(FrontierNodeSchema),
});
export type FissionNodeResponse = z.infer<typeof FissionNodeResponseSchema>;

export const EscalateNodeRequestSchema = z.object({
  memberId: z.string().nullish(),
  reason: z.string().trim().min(1),
  candidateCount: z.number().int().min(2).max(12).optional(),
  hypotheses: z.array(z.string().trim().min(1)).default([]),
});
export type EscalateNodeRequest = z.infer<typeof EscalateNodeRequestSchema>;

export const EscalateNodeResponseSchema = z.object({
  node: FrontierNodeSchema,
  ledgerEntry: FalsificationEntrySchema,
});
export type EscalateNodeResponse = z.infer<typeof EscalateNodeResponseSchema>;

export const DeliverNodeRequestSchema = z.object({
  memberId: z.string().nullish(),
  summary: z.string().trim().min(1),
});
export type DeliverNodeRequest = z.infer<typeof DeliverNodeRequestSchema>;

export const DeliverNodeResponseSchema = z.object({
  accepted: z.boolean(),
  node: FrontierNodeSchema,
  oracle: OracleResultSchema,
  ledgerEntry: FalsificationEntrySchema.nullish(),
});
export type DeliverNodeResponse = z.infer<typeof DeliverNodeResponseSchema>;

export const CreateFalsificationRequestSchema = z.object({
  nodeId: z.string().nullish(),
  memberId: z.string().nullish(),
  source: FalsificationSourceSchema.optional(),
  hypothesis: z.string().trim().min(1),
  evidence: z.string().trim().min(1),
  constraintRule: z.string().trim().min(1).optional(),
});
export type CreateFalsificationRequest = z.infer<typeof CreateFalsificationRequestSchema>;

export const ApplyRunResultResponseSchema = z.object({
  applied: z.boolean(),
  branchName: z.string(),
  baseBranch: z.string(),
  message: z.string(),
});
export type ApplyRunResultResponse = z.infer<typeof ApplyRunResultResponseSchema>;

export const RunDiffResponseSchema = z.object({
  diff: WorktreeDiffSchema,
});
export type RunDiffResponse = z.infer<typeof RunDiffResponseSchema>;

export const RunListResponseSchema = z.object({
  runs: z.array(TeamRunSchema),
});
export type RunListResponse = z.infer<typeof RunListResponseSchema>;

export const MemberInputRequestSchema = z.object({
  data: z.string(),
});
export type MemberInputRequest = z.infer<typeof MemberInputRequestSchema>;

export const MemberOutputResponseSchema = z.object({
  memberId: z.string(),
  output: z.string(),
  byteLength: z.number().int().min(0),
});
export type MemberOutputResponse = z.infer<typeof MemberOutputResponseSchema>;

export const HealthResponseSchema = z.object({
  ok: z.boolean(),
  version: z.string(),
  uptimeMs: z.number(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const RouterProfilesResponseSchema = z.object({
  profiles: z.array(AgentProfileSchema),
  stats: z.array(ModelCapabilityStatSchema),
});
export type RouterProfilesResponse = z.infer<typeof RouterProfilesResponseSchema>;

export const CalibrateRouterRequestSchema = z.object({
  cliTypes: z.array(CliTypeSchema).optional(),
  profiles: z.array(AgentProfileSchema).optional(),
  domains: z.array(CapabilityDomainSchema).optional(),
  timeoutMs: z.number().int().min(2000).max(300000).optional(),
  quick: z.boolean().optional(),
});
export type CalibrateRouterRequest = z.infer<typeof CalibrateRouterRequestSchema>;

export const CalibrationProbeResultSchema = z.object({
  profileId: z.string(),
  cliType: CliTypeSchema,
  model: z.string(),
  effort: ReasoningEffortSchema,
  domain: CapabilityDomainSchema,
  passed: z.boolean(),
  durationMs: z.number().min(0),
  timedOut: z.boolean().default(false),
  output: z.string().default(""),
});
export type CalibrationProbeResult = z.infer<typeof CalibrationProbeResultSchema>;

export const CalibrateRouterResponseSchema = z.object({
  discoveredProfiles: z.array(AgentProfileSchema),
  probes: z.array(CalibrationProbeResultSchema),
  updatedStats: z.array(ModelCapabilityStatSchema),
});
export type CalibrateRouterResponse = z.infer<typeof CalibrateRouterResponseSchema>;
