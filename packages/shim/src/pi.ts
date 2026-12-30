import { type TokenUsageInput, type WebhookDecision } from "@swarm-it/protocol";
import {
  extractCurrentWork,
  extractTokenUsage,
  extractTokenUsageFromSource,
  parseWebhookDecisionResponse,
  resolveHookTimeoutMs,
  resolveWebhookTarget,
} from "./hook.js";

export interface PiMessage {
  role: string;
  content?: string | Array<{ type: string; text?: string; [key: string]: unknown }>;
  usage?: Record<string, unknown>;
}

export interface PiEvent {
  toolName?: string;
  toolCallId?: string;
  input?: unknown;
  messages?: PiMessage[];
  usage?: Record<string, unknown>;
  token_usage?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  details?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PiSessionEntry {
  type?: string;
  message?: PiMessage;
}

export interface PiExtensionContext {
  sessionManager?: {
    getEntries?: () => readonly PiSessionEntry[];
  };
}

export type PiHookName = "session_start" | "agent_start" | "tool_call" | "tool_result" | "agent_end";
export type PiHookHandler = (
  event: PiEvent,
  ctx?: PiExtensionContext,
) => Promise<void | { block: true; reason: string }>;

export interface PiExtensionApi {
  on(name: PiHookName, handler: PiHookHandler): void;
  sendUserMessage?(message: string): void | Promise<void>;
}

export interface PiHookExtensionOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  failClosed?: boolean;
  onDiagnostic?: (message: string) => void;
  onBlock?: (info: { toolName?: string; reason: string; event: PiEvent }) => void;
}

export function extractLastAssistantText(messages?: PiMessage[]): string | undefined {
  if (!messages) return;
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, content } = messages[i];
    if (role !== "assistant") continue;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return;
    const text = content
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
    return text || undefined;
  }
}

function extractPiMessagesTokenUsage(messages?: PiMessage[]): TokenUsageInput | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  let found = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalTokens = 0;
  let hasInput = false;
  let hasOutput = false;
  let hasCacheRead = false;
  let hasCacheWrite = false;
  let hasTotal = false;

  for (const msg of messages) {
    if (msg.role !== "assistant" || !msg.usage) continue;
    const parsed = extractTokenUsageFromSource(msg.usage);
    if (!parsed) continue;
    found = true;
    if (parsed.inputTokens !== undefined) {
      hasInput = true;
      inputTokens += parsed.inputTokens;
    }
    if (parsed.outputTokens !== undefined) {
      hasOutput = true;
      outputTokens += parsed.outputTokens;
    }
    if (parsed.cacheReadTokens !== undefined) {
      hasCacheRead = true;
      cacheReadTokens += parsed.cacheReadTokens;
    }
    if (parsed.cacheWriteTokens !== undefined) {
      hasCacheWrite = true;
      cacheWriteTokens += parsed.cacheWriteTokens;
    }
    if (parsed.totalTokens !== undefined) {
      hasTotal = true;
      totalTokens += parsed.totalTokens;
    }
  }

  if (!found) return undefined;
  return {
    ...(hasInput ? { inputTokens } : {}),
    ...(hasOutput ? { outputTokens } : {}),
    ...(hasCacheRead ? { cacheReadTokens } : {}),
    ...(hasCacheWrite ? { cacheWriteTokens } : {}),
    ...(hasTotal ? { totalTokens } : {}),
  };
}

export function extractPiTokenUsage(
  name: PiHookName,
  event: PiEvent,
  ctx?: PiExtensionContext,
): TokenUsageInput | undefined {
  const direct = extractTokenUsage(event);
  if (direct) return direct;
  if (name === "tool_result" && event.details && typeof event.details === "object") {
    const fromDetails = extractTokenUsageFromSource(event.details.usage);
    if (fromDetails) return fromDetails;
  }
  if (name === "agent_end") {
    const fromMessages = extractPiMessagesTokenUsage(event.messages);
    if (fromMessages) {
      return ctx ? { ...fromMessages, mode: "cumulative" } : fromMessages;
    }
  }
  if (
    (name === "tool_call" || name === "tool_result" || name === "agent_end") &&
    typeof ctx?.sessionManager?.getEntries === "function"
  ) {
    try {
      const entries = ctx.sessionManager.getEntries();
      const sessionMessages = entries
        .map(e => e?.message)
        .filter((m): m is PiMessage => Boolean(m));
      const fromSession = extractPiMessagesTokenUsage(sessionMessages);
      if (fromSession) {
        return { ...fromSession, mode: "cumulative" };
      }
    } catch {
      // Ignore session inspection failures and fall back gracefully.
    }
  }
  return undefined;
}

const nonEmpty = (value?: string): string | undefined =>
  value && value.trim().length > 0 ? value : undefined;

export function createPiHookExtension(
  options: PiHookExtensionOptions = {},
): (pi: PiExtensionApi) => void {
  const { env = process.env, fetchImpl = fetch, onDiagnostic = console.error } = options;
  const failClosed = options.failClosed ?? (env.SWARM_FAIL_CLOSED === "1");

  async function post(
    name: PiHookName,
    event: PiEvent,
    ctx?: PiExtensionContext,
  ): Promise<WebhookDecision> {
    const tokenUsage = extractPiTokenUsage(name, event, ctx);
    const rawPayload: Record<string, unknown> = {
      hook_event_name: name,
      ...event,
      ...(tokenUsage !== undefined && event.usage === undefined ? { usage: tokenUsage } : {}),
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), resolveHookTimeoutMs("pi", rawPayload, env));
    try {
      const target = resolveWebhookTarget(env);
      if (!target) {
        throw new Error(
          "Missing SWARM_WEBHOOK_URL, or SWARM_DAEMON_URL with SWARM_MEMBER_ID or SWARM_RUN_ID",
        );
      }
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const token = nonEmpty(env.SWARM_TOKEN?.trim());
      if (token) headers.Authorization = `Bearer ${token}`;

      const runId = nonEmpty(env.SWARM_RUN_ID?.trim());
      let bodyPayload: Record<string, unknown>;
      if (target.mode === "ingest") {
        const externalMemberId = nonEmpty(env.SWARM_EXTERNAL_MEMBER_ID?.trim());
        const currentWork = extractCurrentWork(rawPayload);
        bodyPayload = {
          runId,
          ...(externalMemberId ? { externalMemberId } : {}),
          cliType: "pi",
          rawPayload,
          ...(tokenUsage ? { usage: tokenUsage } : {}),
          ...(currentWork ? { member: { currentWork } } : {}),
        };
      } else {
        bodyPayload = {
          cliType: "pi",
          rawPayload,
          ...(runId ? { runId } : {}),
        };
      }

      const response = await fetchImpl(target.url, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}`);
      return parseWebhookDecisionResponse(await response.json());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onDiagnostic(`swarm-it pi ${name}: ${message}`);
      if (!failClosed) return { action: "allow" };
      if (name === "tool_call") return { action: "block", reason: "Webhook failed" };
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  return (pi) => {
    pi.on("session_start", async (event, ctx) => {
      await post("session_start", event, ctx);
    });
    pi.on("agent_start", async (event, ctx) => {
      await post("agent_start", event, ctx);
    });
    pi.on("tool_call", async (event, ctx) => {
      const decision = await post(
        "tool_call",
        {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          input: event.input ?? {},
          ...event,
        },
        ctx,
      );
      if (decision.action === "deny" || decision.action === "block") {
        const reason = nonEmpty(decision.reason) ?? "Blocked by swarm-it policy";
        options.onBlock?.({ toolName: event.toolName, reason, event });
        return { block: true, reason };
      }
    });
    pi.on("tool_result", async (event, ctx) => {
      await post(
        "tool_result",
        {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          input: event.input ?? {},
          isError: event.isError,
          error: event.error,
          content: event.content,
          ...event,
        },
        ctx,
      );
    });
    pi.on("agent_end", async (event, ctx) => {
      const decision = await post(
        "agent_end",
        {
          lastAssistantMessage: extractLastAssistantText(event.messages),
          messages: event.messages,
          ...event,
        },
        ctx,
      );
      if (decision.action === "continue" || decision.action === "block") {
        const msg = nonEmpty(decision.injectMessage) ?? nonEmpty(decision.reason);
        if (msg) await pi.sendUserMessage?.(msg);
      }
    });
  };
}
