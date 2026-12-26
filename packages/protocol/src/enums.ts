import { z } from "zod";

export const MAX_MAILBOX_HOPS = 4;
export const DEFAULT_MAX_CONTINUATION_TURNS = 20;
export const DEFAULT_DAEMON_PORT = 4318;

export const LifecycleStateSchema = z.enum([
  "SPAWNING",
  "READY",
  "WORKING",
  "TOOL_ACTIVE",
  "VERIFYING_STOP",
  "IDLE",
  "ESCALATED",
  "CRASHED",
  "TERMINATED",
]);
export type LifecycleState = z.infer<typeof LifecycleStateSchema>;

export const CliTypeSchema = z.enum(["codex", "agy", "pi"]);
export type CliType = z.infer<typeof CliTypeSchema>;

export const CapabilityTierSchema = z.enum(["T1_LEAD", "T2_BUILDER", "T3_SCOUT"]);
export type CapabilityTier = z.infer<typeof CapabilityTierSchema>;

export const ProbeStatusSchema = z.enum([
  "UNPROBED",
  "VERIFIED",
  "TOOL_UNSTABLE",
  "HOOK_BROKEN",
]);
export type ProbeStatus = z.infer<typeof ProbeStatusSchema>;

export const TeamStatusSchema = z.enum([
  "CREATED",
  "ACTIVE",
  "PAUSED",
  "COMPLETED",
  "ARCHIVED",
]);
export type TeamStatus = z.infer<typeof TeamStatusSchema>;

export const MemberRoleSchema = z.enum(["LEAD", "BUILDER", "SCOUT"]);
export type MemberRole = z.infer<typeof MemberRoleSchema>;

export const TaskStatusSchema = z.enum([
  "PENDING",
  "READY",
  "IN_PROGRESS",
  "VERIFYING",
  "DONE",
  "FAILED",
  "ESCALATED",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const WebhookDecisionActionSchema = z.enum(["allow", "block", "deny", "continue"]);
export type WebhookDecisionAction = z.infer<typeof WebhookDecisionActionSchema>;
