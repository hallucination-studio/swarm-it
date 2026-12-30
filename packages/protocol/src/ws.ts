import { z } from "zod";
import {
  FalsificationEntrySchema,
  FrontierNodeSchema,
  NodeProposalSchema,
  RunEventRecordSchema,
  RunInsightsSchema,
  RunMemberSchema,
  TeamRunSchema,
} from "./entities.js";

export const WsEventEnvelopeSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("run.created"),
    run: TeamRunSchema,
  }),
  z.object({
    type: z.literal("run.updated"),
    run: TeamRunSchema,
    insights: RunInsightsSchema.optional(),
  }),
  z.object({
    type: z.literal("node.updated"),
    runId: z.string(),
    node: FrontierNodeSchema,
  }),
  z.object({
    type: z.literal("proposal.updated"),
    runId: z.string(),
    proposal: NodeProposalSchema,
  }),
  z.object({
    type: z.literal("ledger.created"),
    runId: z.string(),
    entry: FalsificationEntrySchema,
  }),
  z.object({
    type: z.literal("member.updated"),
    runId: z.string(),
    member: RunMemberSchema,
  }),
  z.object({
    type: z.literal("run.event"),
    runId: z.string(),
    event: RunEventRecordSchema,
  }),
  z.object({
    type: z.literal("member.pty_data"),
    runId: z.string(),
    memberId: z.string(),
    chunk: z.string(),
  }),
  z.object({
    type: z.literal("member.pty_snapshot"),
    runId: z.string(),
    memberId: z.string(),
    output: z.string(),
  }),
]);
export type WsEventEnvelope = z.infer<typeof WsEventEnvelopeSchema>;

export const WsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("subscribe"),
    runId: z.string().optional(),
  }),
  z.object({
    type: z.literal("unsubscribe"),
    runId: z.string().optional(),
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
