// Pi loads this file from the member's worktree without workspace dependencies.
declare const process: { env: Record<string, string | undefined> };

interface WebhookDecision {
  action: "allow" | "deny" | "block" | "continue";
  reason?: string;
  injectMessage?: string;
}

interface TokenUsageInput {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  mode?: "delta" | "cumulative";
}

type WebhookTarget = { url: string; mode: "lifecycle" | "ingest" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const nonEmpty = (value?: string): string | undefined =>
  value && value.trim().length > 0 ? value : undefined;

const WebhookDecisionSchema = {
  parse(value: unknown): WebhookDecision {
    if (!isRecord(value)) {
      throw new Error("Invalid webhook decision");
    }
    const { action, reason, injectMessage } = value;
    if (
      (action !== "allow" && action !== "deny" && action !== "block" && action !== "continue") ||
      (reason !== undefined && typeof reason !== "string") ||
      (injectMessage !== undefined && typeof injectMessage !== "string")
    ) {
      throw new Error("Invalid webhook decision");
    }
    return { action, reason, injectMessage };
  },
};

function parseWebhookDecisionResponse(payload: unknown): WebhookDecision {
  if (isRecord(payload) && "decision" in payload) {
    return WebhookDecisionSchema.parse(payload.decision);
  }
  return WebhookDecisionSchema.parse(payload);
}

function resolveWebhookTarget(env: typeof process.env): WebhookTarget | undefined {
  const url = nonEmpty(env.SWARM_WEBHOOK_URL?.trim());
  if (url) return { url, mode: "lifecycle" };

  const daemonUrl = nonEmpty(env.SWARM_DAEMON_URL?.trim())?.replace(/\/+$/, "");
  if (!daemonUrl) return undefined;

  const memberId = nonEmpty(env.SWARM_MEMBER_ID?.trim());
  if (memberId) {
    return {
      url: `${daemonUrl}/api/webhooks/lifecycle/${encodeURIComponent(memberId)}`,
      mode: "lifecycle",
    };
  }

  const runId = nonEmpty(env.SWARM_RUN_ID?.trim());
  if (runId) {
    return {
      url: `${daemonUrl}/api/webhooks/ingest`,
      mode: "ingest",
    };
  }

  return undefined;
}

function resolveHookTimeoutMs(
  rawPayload: Record<string, unknown>,
  env: typeof process.env,
): number {
  const timeout = Number(env.SWARM_HOOK_TIMEOUT_MS);
  if (Number.isInteger(timeout) && timeout > 0) return timeout;
  const name = rawPayload.hook_event_name;
  return name === "Stop" || name === "agent_end" ? 60_000 : 15_000;
}

function truncateSummary(text: string, maxLen = 160): string {
  const normalized = text.trim().replace(/\s+/g, " ");
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 3)}...`;
}

function pickNonNegInt(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "number" && Number.isInteger(val) && val >= 0) {
      return val;
    }
  }
  return undefined;
}

function extractTokenUsageFromSource(source: unknown): TokenUsageInput | undefined {
  if (!isRecord(source)) return undefined;
  const inputTokens = pickNonNegInt(source, [
    "inputTokens",
    "input_tokens",
    "input",
    "promptTokens",
    "prompt_tokens",
  ]);
  const outputTokens = pickNonNegInt(source, [
    "outputTokens",
    "output_tokens",
    "output",
    "completionTokens",
    "completion_tokens",
  ]);
  const cacheReadTokens = pickNonNegInt(source, [
    "cacheReadTokens",
    "cache_read_tokens",
    "cacheRead",
    "cache_read_input_tokens",
    "cached_input_tokens",
  ]);
  const cacheWriteTokens = pickNonNegInt(source, [
    "cacheWriteTokens",
    "cache_write_tokens",
    "cacheWrite",
    "cache_creation_input_tokens",
  ]);
  const totalTokens = pickNonNegInt(source, ["totalTokens", "total_tokens", "total"]);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }

  const mode =
    source.mode === "cumulative" ? "cumulative" : source.mode === "delta" ? "delta" : undefined;

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(mode !== undefined ? { mode } : {}),
  };
}

function extractCurrentWork(rawPayload: Record<string, unknown>): string | undefined {
  for (const key of ["currentWork", "current_work", "summary"] as const) {
    const val = rawPayload[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return truncateSummary(val);
    }
  }
  for (const key of ["prompt", "user_prompt"] as const) {
    const val = rawPayload[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return truncateSummary(val);
    }
  }
  const toolName =
    typeof rawPayload.toolName === "string"
      ? rawPayload.toolName
      : typeof rawPayload.tool_name === "string"
        ? rawPayload.tool_name
        : undefined;
  if (toolName && toolName.trim().length > 0) {
    const toolInput =
      (isRecord(rawPayload.toolInput) ? rawPayload.toolInput : undefined) ??
      (isRecord(rawPayload.tool_input) ? rawPayload.tool_input : undefined) ??
      (isRecord(rawPayload.input) ? rawPayload.input : undefined);
    let target: string | undefined;
    if (toolInput) {
      for (const key of ["file_path", "path", "filePath", "command", "cmd", "pattern", "query", "url"]) {
        const val = toolInput[key];
        if (typeof val === "string" && val.trim().length > 0) {
          target = val;
          break;
        }
      }
    }
    return target
      ? truncateSummary(`Running ${toolName.trim()}: ${target}`)
      : truncateSummary(`Running ${toolName.trim()}`);
  }
  for (const key of ["lastAssistantMessage", "last_assistant_message"] as const) {
    const val = rawPayload[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return truncateSummary(val);
    }
  }
  return undefined;
}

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
  env?: typeof process.env;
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

function extractPiTokenUsage(
  name: PiHookName,
  event: PiEvent,
  ctx?: PiExtensionContext,
): TokenUsageInput | undefined {
  const metricsTokens = isRecord(event.metrics) ? event.metrics.tokens : undefined;
  const direct =
    extractTokenUsageFromSource(event.usage) ??
    extractTokenUsageFromSource(event.token_usage) ??
    extractTokenUsageFromSource(metricsTokens);
  if (direct) return direct;
  if (name === "tool_result" && isRecord(event.details)) {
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
    const fallbackSessionId = nonEmpty(env.SWARM_SESSION_ID?.trim());
    const rawPayload: Record<string, unknown> = {
      hook_event_name: name,
      ...(fallbackSessionId && event.sessionId === undefined && event.session_id === undefined
        ? { sessionId: fallbackSessionId }
        : {}),
      ...event,
      ...(tokenUsage !== undefined && event.usage === undefined ? { usage: tokenUsage } : {}),
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), resolveHookTimeoutMs(rawPayload, env));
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

export default function swarmPiHook(pi: PiExtensionApi): void {
  createPiHookExtension()(pi);
}
