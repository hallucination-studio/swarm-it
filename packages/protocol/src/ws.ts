import { z } from "zod";
import { LifecycleStateSchema } from "./enums.js";
import {
  AgentProfileSchema,
  MailboxMessageSchema,
  ProbeReportSchema,
  TaskSchema,
  TeamMemberSchema,
  TeamSchema,
} from "./entities.js";
import { NormalizedHookEventKindSchema, WebhookDecisionSchema } from "./webhooks.js";

export const WsEventEnvelopeSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("member.state_changed"),
    teamId: z.string(),
    memberId: z.string(),
    previousState: LifecycleStateSchema,
    nextState: LifecycleStateSchema,
    member: TeamMemberSchema,
  }),
  z.object({
    type: z.literal("member.pty_data"),
    teamId: z.string(),
    memberId: z.string(),
    chunk: z.string(),
  }),
  z.object({
    type: z.literal("member.escalated"),
    teamId: z.string(),
    memberId: z.string(),
    taskId: z.string().nullish(),
    reason: z.string(),
    strikeCount: z.number(),
  }),
  z.object({
    type: z.literal("task.updated"),
    teamId: z.string(),
    task: TaskSchema,
  }),
  z.object({
    type: z.literal("mailbox.message"),
    teamId: z.string(),
    message: MailboxMessageSchema,
  }),
  z.object({
    type: z.literal("team.updated"),
    team: TeamSchema,
  }),
  z.object({
    type: z.literal("probe.updated"),
    profileId: z.string(),
    report: ProbeReportSchema,
    profile: AgentProfileSchema,
  }),
  z.object({
    type: z.literal("webhook.received"),
    teamId: z.string(),
    memberId: z.string(),
    kind: NormalizedHookEventKindSchema,
    decision: WebhookDecisionSchema,
    timestamp: z.string(),
  }),
]);
export type WsEventEnvelope = z.infer<typeof WsEventEnvelopeSchema>;

export const WsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("subscribe"),
    teamId: z.string().optional(),
  }),
  z.object({
    type: z.literal("unsubscribe"),
    teamId: z.string().optional(),
  }),
  z.object({
    type: z.literal("pty.input"),
    memberId: z.string(),
    data: z.string(),
  }),
  z.object({
    type: z.literal("pty.resize"),
    memberId: z.string(),
    cols: z.number().int().min(1),
    rows: z.number().int().min(1),
  }),
  z.object({ type: z.literal("ping") }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;
