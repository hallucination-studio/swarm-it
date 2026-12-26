import { z } from "zod";
import { CliTypeSchema, WebhookDecisionActionSchema } from "./enums.js";

export const WebhookRequestSchema = z.object({
  cliType: CliTypeSchema,
  rawPayload: z.record(z.unknown()),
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
