import { z } from "zod";
import {
  CliTypeSchema,
  MemberRoleSchema,
  MemberStatusSchema,
  PulseKindSchema,
  RunEventKindSchema,
  RunStatusSchema,
  TokenUsageModeSchema,
  WebhookDecisionActionSchema,
} from "./enums.js";
import { RunMemberSchema, TeamRunSchema } from "./entities.js";

export const TokenUsageInputSchema = z.object({
  inputTokens: z.number().int().min(0).optional(),
  outputTokens: z.number().int().min(0).optional(),
  cacheReadTokens: z.number().int().min(0).optional(),
  cacheWriteTokens: z.number().int().min(0).optional(),
  totalTokens: z.number().int().min(0).optional(),
  mode: TokenUsageModeSchema.optional(),
});
export type TokenUsageInput = z.infer<typeof TokenUsageInputSchema>;

export const ProgressInputSchema = z.object({
  completed: z.number().int().min(0).optional(),
  total: z.number().int().min(0).optional(),
  progressPct: z.number().min(0).max(100).optional(),
});
export type ProgressInput = z.infer<typeof ProgressInputSchema>;

export const WebhookRequestSchema = z.object({
  cliType: CliTypeSchema,
  rawPayload: z.record(z.unknown()),
  runId: z.string().optional(),
});
export type WebhookRequest = z.infer<typeof WebhookRequestSchema>;

export const NormalizedHookEventKindSchema = z.enum([
  "session_start",
  "turn_start",
  "pre_tool_use",
  "post_tool_use",
  "stop",
  "session_end",
  "interrupt",
]);
export type NormalizedHookEventKind = z.infer<typeof NormalizedHookEventKindSchema>;

const hookFields = {
  cliType: CliTypeSchema,
  nativeSessionId: z.string().optional(),
  rawEventName: z.string().optional(),
  model: z.string().optional(),
  tokenUsage: TokenUsageInputSchema.optional(),
  currentWork: z.string().optional(),
  progress: ProgressInputSchema.optional(),
};

const toolFields = {
  ...hookFields,
  toolName: z.string(),
  toolInput: z.record(z.unknown()),
  toolUseId: z.string().optional(),
  cwd: z.string().optional(),
  workspaceCwd: z.string().optional(),
};

export const NormalizedHookEventSchema = z.discriminatedUnion("kind", [
  z.object({
    ...hookFields,
    kind: z.literal("session_start"),
    transcriptPath: z.string().optional(),
    cwd: z.string().optional(),
    model: z.string().optional(),
  }),
  z.object({
    ...hookFields,
    kind: z.literal("turn_start"),
    prompt: z.string().optional(),
    turnId: z.string().optional(),
    invocationNum: z.number().optional(),
  }),
  z.object({
    ...toolFields,
    kind: z.literal("pre_tool_use"),
    reviewOnly: z.boolean().optional(),
  }),
  z.object({
    ...toolFields,
    kind: z.literal("post_tool_use"),
    toolResponse: z.unknown().optional(),
    error: z.string().optional(),
  }),
  z.object({
    ...hookFields,
    kind: z.literal("stop"),
    transcriptPath: z.string().optional(),
    lastAssistantMessage: z.string().optional(),
    stopHookActive: z.boolean().optional(),
    terminationReason: z.string().optional(),
    continuationActive: z.boolean().optional(),
    error: z.string().optional(),
    turnId: z.string().optional(),
  }),
  z.object({
    ...hookFields,
    kind: z.literal("session_end"),
    reason: z.string().optional(),
  }),
  z.object({
    ...hookFields,
    kind: z.literal("interrupt"),
    reason: z.string().optional(),
  }),
]);
export type NormalizedHookEvent = z.infer<typeof NormalizedHookEventSchema>;

export const WebhookDecisionSchema = z.object({
  action: WebhookDecisionActionSchema,
  reason: z.string().optional(),
  injectMessage: z.string().optional(),
});
export type WebhookDecision = z.infer<typeof WebhookDecisionSchema>;

export const WebhookIngestRunPatchSchema = z.object({
  title: z.string().min(1).optional(),
  requirement: z.string().optional(),
  repoPath: z.string().optional(),
  baseBranch: z.string().min(1).optional(),
  cliType: CliTypeSchema.optional(),
  status: RunStatusSchema.optional(),
  progressPct: z.number().min(0).max(100).optional(),
  summary: z.string().nullish(),
});
export type WebhookIngestRunPatch = z.infer<typeof WebhookIngestRunPatchSchema>;

export const WebhookIngestMemberPatchSchema = z.object({
  nodeId: z.string().nullish(),
  pulseKind: PulseKindSchema.nullish(),
  lens: z.string().nullish(),
  name: z.string().min(1).optional(),
  role: MemberRoleSchema.optional(),
  cliType: CliTypeSchema.optional(),
  model: z.string().nullish(),
  status: MemberStatusSchema.optional(),
  currentWork: z.string().optional(),
  currentTool: z.string().nullish(),
  nativeSessionId: z.string().nullish(),
  worktreePath: z.string().nullish(),
  branchName: z.string().nullish(),
  pid: z.number().int().min(1).nullish(),
});
export type WebhookIngestMemberPatch = z.infer<typeof WebhookIngestMemberPatchSchema>;

export const WebhookIngestEventSchema = z.object({
  kind: RunEventKindSchema,
  summary: z.string().optional(),
  toolName: z.string().optional(),
  toolInput: z.record(z.unknown()).optional(),
  error: z.string().optional(),
  durationMs: z.number().min(0).optional(),
});
export type WebhookIngestEvent = z.infer<typeof WebhookIngestEventSchema>;

export const WebhookIngestRequestSchema = z.object({
  runId: z.string().optional(),
  externalRunId: z.string().optional(),
  run: WebhookIngestRunPatchSchema.optional(),
  nodeId: z.string().optional(),
  memberId: z.string().optional(),
  externalMemberId: z.string().optional(),
  parentExternalMemberId: z.string().optional(),
  member: WebhookIngestMemberPatchSchema.optional(),
  event: WebhookIngestEventSchema.optional(),
  progress: ProgressInputSchema.optional(),
  usage: TokenUsageInputSchema.optional(),
  cliType: CliTypeSchema.optional(),
  rawPayload: z.record(z.unknown()).optional(),
});
export type WebhookIngestRequest = z.infer<typeof WebhookIngestRequestSchema>;

export const WebhookIngestResponseSchema = z.object({
  ok: z.literal(true),
  run: TeamRunSchema,
  member: RunMemberSchema.nullish(),
  webhookToken: z.string().nullish(),
  decision: WebhookDecisionSchema,
});
export type WebhookIngestResponse = z.infer<typeof WebhookIngestResponseSchema>;
