import { z } from "zod";
import { CapabilityTierSchema, CliTypeSchema, MemberRoleSchema, TaskStatusSchema } from "./enums.js";
import { MailboxMessageSchema, TaskSchema, TeamMemberSchema, TeamSchema } from "./entities.js";

export const CreateProfileRequestSchema = z.object({
  name: z.string().min(1),
  cliType: CliTypeSchema,
  binaryPath: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string()).optional(),
  tier: CapabilityTierSchema,
});
export type CreateProfileRequest = z.infer<typeof CreateProfileRequestSchema>;

export const UpdateProfileRequestSchema = CreateProfileRequestSchema.partial();
export type UpdateProfileRequest = z.infer<typeof UpdateProfileRequestSchema>;

export const CreateTeamRequestSchema = z.object({
  name: z.string().min(1),
  repoPath: z.string().min(1),
  baseBranch: z.string().optional(),
});
export type CreateTeamRequest = z.infer<typeof CreateTeamRequestSchema>;

export const CreateMemberRequestSchema = z.object({
  profileId: z.string().min(1),
  name: z.string().min(1),
  role: MemberRoleSchema,
  maxContinuationTurns: TeamMemberSchema.shape.maxContinuationTurns.optional(),
});
export type CreateMemberRequest = z.infer<typeof CreateMemberRequestSchema>;

export const WakeMemberRequestSchema = z.object({
  message: z.string().min(1),
});
export type WakeMemberRequest = z.infer<typeof WakeMemberRequestSchema>;

export const MemberInputRequestSchema = z.object({
  data: z.string(),
});
export type MemberInputRequest = z.infer<typeof MemberInputRequestSchema>;

export const CreateTaskRequestSchema = z.object({
  title: z.string().min(1),
  specMarkdown: z.string(),
  allowedPaths: z.array(z.string()).optional(),
  verifyCommand: z.string().nullish(),
  dependsOn: z.array(z.string()).optional(),
  assigneeMemberId: z.string().nullish(),
});
export type CreateTaskRequest = z.infer<typeof CreateTaskRequestSchema>;

export const UpdateTaskRequestSchema = CreateTaskRequestSchema.partial().extend({
  status: TaskStatusSchema.optional(),
  resultSummary: z.string().nullish(),
});
export type UpdateTaskRequest = z.infer<typeof UpdateTaskRequestSchema>;

export const AssignTaskRequestSchema = z.object({
  memberId: z.string().min(1),
});
export type AssignTaskRequest = z.infer<typeof AssignTaskRequestSchema>;

export const SendMailboxMessageRequestSchema = z.object({
  fromMemberId: z.string().nullish(),
  toMemberId: z.string().min(1),
  taskId: z.string().nullish(),
  content: z.string().min(1),
  hopCount: MailboxMessageSchema.shape.hopCount.optional(),
});
export type SendMailboxMessageRequest = z.infer<typeof SendMailboxMessageRequestSchema>;

export const MergeWorktreeRequestSchema = z.object({
  commitMessage: z.string().optional(),
  cleanup: z.boolean().optional(),
});
export type MergeWorktreeRequest = z.infer<typeof MergeWorktreeRequestSchema>;

export const MergeWorktreeResponseSchema = z.object({
  merged: z.boolean(),
  baseBranch: z.string().optional(),
  commitSha: z.string().optional(),
  conflictFiles: z.array(z.string()).optional(),
  message: z.string().optional(),
});
export type MergeWorktreeResponse = z.infer<typeof MergeWorktreeResponseSchema>;

export const TeamDetailResponseSchema = z.object({
  team: TeamSchema,
  members: z.array(TeamMemberSchema),
  tasks: z.array(TaskSchema),
});
export type TeamDetailResponse = z.infer<typeof TeamDetailResponseSchema>;

export const MemberHandoffRequestSchema = z.object({
  targetProfileId: z.string().min(1).optional(),
  targetMemberId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
});
export type MemberHandoffRequest = z.infer<typeof MemberHandoffRequestSchema>;

export const MemberHandoffResponseSchema = z.object({
  escalatedMember: TeamMemberSchema,
  leadMember: TeamMemberSchema,
  task: TaskSchema.nullable(),
});
export type MemberHandoffResponse = z.infer<typeof MemberHandoffResponseSchema>;

export const HealthResponseSchema = z.object({
  ok: z.boolean(),
  version: z.string(),
  uptimeMs: z.number(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
