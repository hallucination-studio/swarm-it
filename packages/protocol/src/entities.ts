import { z } from "zod";
import {
  CapabilityTierSchema,
  CliTypeSchema,
  LifecycleStateSchema,
  MAX_MAILBOX_HOPS,
  MemberRoleSchema,
  ProbeStatusSchema,
  TaskStatusSchema,
  TeamStatusSchema,
  WebhookDecisionActionSchema,
} from "./enums.js";

export const ProbeStepsSchema = z.object({
  readOk: z.boolean(),
  editOk: z.boolean(),
  hookOk: z.boolean(),
});
export type ProbeSteps = z.infer<typeof ProbeStepsSchema>;

export const ProbeReportSchema = z.object({
  profileId: z.string(),
  status: ProbeStatusSchema,
  steps: ProbeStepsSchema,
  firstTokenLatencyMs: z.number().nullish(),
  totalDurationMs: z.number(),
  error: z.string().nullish(),
  recommendedTier: CapabilityTierSchema.nullish(),
  probedAt: z.string(),
});
export type ProbeReport = z.infer<typeof ProbeReportSchema>;

export const AgentProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  cliType: CliTypeSchema,
  binaryPath: z.string(),
  args: z.array(z.string()),
  env: z.record(z.string()),
  tier: CapabilityTierSchema,
  probeStatus: ProbeStatusSchema,
  passRate: z.number(),
  lastProbedAt: z.string().nullish(),
  probeDetails: ProbeReportSchema.nullish(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

export const TeamSchema = z.object({
  id: z.string(),
  name: z.string(),
  repoPath: z.string(),
  baseBranch: z.string(),
  status: TeamStatusSchema,
  leadMemberId: z.string().nullish(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Team = z.infer<typeof TeamSchema>;

export const TeamMemberSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  profileId: z.string(),
  name: z.string(),
  role: MemberRoleSchema,
  worktreePath: z.string().nullish(),
  branchName: z.string().nullish(),
  nativeSessionId: z.string().nullish(),
  transcriptPath: z.string().nullish(),
  lifecycleState: LifecycleStateSchema,
  pid: z.number().nullish(),
  strikeCount: z.number().int().min(0),
  continuationCount: z.number().int().min(0),
  maxContinuationTurns: z.number().int().min(1),
  toolErrorCount: z.number().int().min(0),
  lastErrorToolName: z.string().nullish(),
  lastError: z.string().nullish(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TeamMember = z.infer<typeof TeamMemberSchema>;

export const TaskSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  title: z.string(),
  specMarkdown: z.string(),
  allowedPaths: z.array(z.string()),
  verifyCommand: z.string().nullish(),
  dependsOn: z.array(z.string()),
  assigneeMemberId: z.string().nullish(),
  status: TaskStatusSchema,
  resultSummary: z.string().nullish(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof TaskSchema>;

export const MailboxMessageSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  fromMemberId: z.string().nullish(),
  toMemberId: z.string(),
  taskId: z.string().nullish(),
  content: z.string(),
  hopCount: z.number().int().min(0).max(MAX_MAILBOX_HOPS),
  deliveredAt: z.string().nullish(),
  createdAt: z.string(),
});
export type MailboxMessage = z.infer<typeof MailboxMessageSchema>;

export const ProfileScorecardSchema = z.object({
  profileId: z.string(),
  totalTasks: z.number(),
  completedTasks: z.number(),
  firstPassCount: z.number(),
  firstPassRate: z.number(),
  boundaryViolations: z.number(),
  escalationCount: z.number(),
  avgDurationMs: z.number(),
});
export type ProfileScorecard = z.infer<typeof ProfileScorecardSchema>;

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

export const LifecycleEventRecordSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  memberId: z.string(),
  eventKind: z.string(),
  stateBefore: LifecycleStateSchema,
  stateAfter: LifecycleStateSchema,
  decisionAction: WebhookDecisionActionSchema,
  durationMs: z.number().nullish(),
  boundaryViolation: z.boolean(),
  createdAt: z.string(),
});
export type LifecycleEventRecord = z.infer<typeof LifecycleEventRecordSchema>;
