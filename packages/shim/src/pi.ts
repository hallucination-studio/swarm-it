import { WebhookDecisionSchema, type WebhookDecision } from "@swarm-it/protocol";
import { resolveHookTimeoutMs, resolveWebhookUrl } from "./hook.js";

export interface PiMessage {
  role: string;
  content?: string | Array<{ type: string; text?: string; [key: string]: unknown }>;
}

export interface PiEvent {
  toolName?: string;
  toolCallId?: string;
  input?: unknown;
  messages?: PiMessage[];
  [key: string]: unknown;
}

export type PiHookName = "session_start" | "agent_start" | "tool_call" | "tool_result" | "agent_end";
export type PiHookHandler = (event: PiEvent) => Promise<void | { block: true; reason: string }>;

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

const nonEmpty = (value?: string): string | undefined =>
  value && value.trim().length > 0 ? value : undefined;

export function createPiHookExtension(
  options: PiHookExtensionOptions = {},
): (pi: PiExtensionApi) => void {
  const { env = process.env, fetchImpl = fetch, onDiagnostic = console.error } = options;
  const failClosed = options.failClosed ?? (env.SWARM_FAIL_CLOSED === "1");

  async function post(name: PiHookName, event: PiEvent): Promise<WebhookDecision> {
    const rawPayload = { hook_event_name: name, ...event };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), resolveHookTimeoutMs("pi", rawPayload, env));
    try {
      const url = resolveWebhookUrl(env);
      if (!url) throw new Error("Missing SWARM_WEBHOOK_URL or SWARM_DAEMON_URL and SWARM_MEMBER_ID");
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (env.SWARM_TOKEN) headers.Authorization = `Bearer ${env.SWARM_TOKEN}`;
      const response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ cliType: "pi", rawPayload }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}`);
      return WebhookDecisionSchema.parse(await response.json());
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
    pi.on("session_start", async (event) => {
      await post("session_start", event);
    });
    pi.on("agent_start", async (event) => {
      await post("agent_start", event);
    });
    pi.on("tool_call", async (event) => {
      const decision = await post("tool_call", {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input: event.input ?? {},
        ...event,
      });
      if (decision.action === "deny" || decision.action === "block") {
        const reason = nonEmpty(decision.reason) ?? "Blocked by swarm-it policy";
        options.onBlock?.({ toolName: event.toolName, reason, event });
        return { block: true, reason };
      }
    });
    pi.on("tool_result", async (event) => {
      await post("tool_result", {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input: event.input ?? {},
        isError: event.isError,
        error: event.error,
        content: event.content,
        ...event,
      });
    });
    pi.on("agent_end", async (event) => {
      const decision = await post("agent_end", {
        lastAssistantMessage: extractLastAssistantText(event.messages),
        messages: event.messages,
        ...event,
      });
      if (decision.action === "continue" || decision.action === "block") {
        const msg = nonEmpty(decision.injectMessage) ?? nonEmpty(decision.reason);
        if (msg) await pi.sendUserMessage?.(msg);
      }
    });
  };
}
