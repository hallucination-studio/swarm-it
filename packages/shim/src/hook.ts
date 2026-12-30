import {
  WebhookDecisionSchema,
  type CliType,
  type TokenUsageInput,
  type WebhookDecision,
} from "@swarm-it/protocol";

export type ShimCliType = CliType;

export interface RunHookCliOptions {
  explicitCliType?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
}

export type WebhookTargetMode = "lifecycle" | "ingest";

export interface WebhookTarget {
  url: string;
  mode: WebhookTargetMode;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const nonEmpty = (value?: string): string | undefined =>
  value && value.trim().length > 0 ? value : undefined;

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

export function extractTokenUsageFromSource(source: unknown): TokenUsageInput | undefined {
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

export function extractTokenUsage(rawPayload: Record<string, unknown>): TokenUsageInput | undefined {
  const metricsTokens = isRecord(rawPayload.metrics) ? rawPayload.metrics.tokens : undefined;
  return (
    extractTokenUsageFromSource(rawPayload.usage) ??
    extractTokenUsageFromSource(rawPayload.token_usage) ??
    extractTokenUsageFromSource(metricsTokens)
  );
}

export function extractCurrentWork(rawPayload: Record<string, unknown>): string | undefined {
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

function parseCliType(value?: string): ShimCliType | undefined {
  const type = value?.trim().toLowerCase();
  if (type === "codex" || type === "agy" || type === "dsh" || type === "pi" || type === "generic") return type;
}

export function inferCliType(
  explicitArg?: string,
  env: NodeJS.ProcessEnv = process.env,
  rawPayload?: Record<string, unknown>,
): ShimCliType {
  const type = parseCliType(explicitArg) ?? parseCliType(env.SWARM_CLI_TYPE);
  if (type) return type;
  if (typeof rawPayload?.hook_event_name === "string") return "codex";
  if (typeof rawPayload?.hookEventName === "string") return "agy";
  return "generic";
}

function eventNameFor(cliType: ShimCliType, payload: Record<string, unknown>): string {
  if (cliType !== "agy" && typeof payload.hook_event_name === "string") {
    return payload.hook_event_name;
  }
  if (cliType !== "codex" && typeof payload.hookEventName === "string") {
    return payload.hookEventName;
  }
  return "";
}

export function formatCliOutput(
  cliType: ShimCliType,
  rawPayload: Record<string, unknown>,
  decision: WebhookDecision,
): Record<string, unknown> {
  const { action, reason, injectMessage } = decision;
  if (cliType === "pi" || cliType === "generic") {
    return {
      action,
      ...(reason !== undefined && { reason }),
      ...(injectMessage !== undefined && { injectMessage }),
    };
  }

  const eventName = eventNameFor(cliType, rawPayload);
  const codex = cliType === "codex" || cliType === "dsh";
  if (eventName === "PreToolUse" || eventName === "Stop") {
    if (action === "allow") return codex ? {} : { decision: "allow" };
    if (eventName === "PreToolUse") {
      return {
        decision: codex ? "block" : "deny",
        reason: nonEmpty(reason) ?? "Blocked by swarm-it policy",
      };
    }
    return {
      decision: codex ? "block" : "continue",
      reason: nonEmpty(injectMessage) ?? nonEmpty(reason) ?? "Continue task",
    };
  }

  const context = nonEmpty(injectMessage);
  if (action !== "allow" || !context) return {};
  if (codex && (eventName === "SessionStart" || eventName === "UserPromptSubmit")) {
    return { hookSpecificOutput: { hookEventName: eventName, additionalContext: context } };
  }
  if (!codex && (eventName === "SessionStart" || eventName === "PreInvocation")) {
    return { injectSteps: [{ systemMessage: { systemMessage: context } }] };
  }
  return {};
}

export function resolveWebhookTarget(
  env: NodeJS.ProcessEnv = process.env,
): WebhookTarget | undefined {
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

export function resolveWebhookUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return resolveWebhookTarget(env)?.url;
}

export function resolveHookTimeoutMs(
  cliType: ShimCliType,
  rawPayload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const timeout = Number(env.SWARM_HOOK_TIMEOUT_MS);
  if (Number.isInteger(timeout) && timeout > 0) return timeout;
  const eventName = eventNameFor(cliType, rawPayload);
  if (eventName === "Stop" || eventName === "agent_end") {
    const stopTimeout = Number(env.SWARM_STOP_TIMEOUT_MS);
    if (Number.isInteger(stopTimeout) && stopTimeout > 0) return stopTimeout;
    return 60_000;
  }
  return 15_000;
}

export async function readStdinWithLimit(
  stream: NodeJS.ReadableStream = process.stdin,
  maxBytes = 2 * 1024 * 1024,
): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new Error(`stdin exceeds ${maxBytes} bytes`);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

function parsePayload(input: string): Record<string, unknown> {
  const payload = input.trim() ? JSON.parse(input) : {};
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Expected a JSON object on stdin");
  }
  return payload;
}

export function parseWebhookDecisionResponse(payload: unknown): WebhookDecision {
  if (isRecord(payload) && "decision" in payload) {
    return WebhookDecisionSchema.parse(payload.decision);
  }
  return WebhookDecisionSchema.parse(payload);
}

export async function runHookCli(options: RunHookCliOptions = {}): Promise<number> {
  const {
    explicitCliType,
    env = process.env,
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;
  let cliType: ShimCliType | undefined;
  let rawPayload: Record<string, unknown> | undefined;
  try {
    rawPayload = parsePayload(await readStdinWithLimit(stdin));
    cliType = inferCliType(explicitCliType, env, rawPayload);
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
      const tokenUsage = extractTokenUsage(rawPayload);
      const currentWork = extractCurrentWork(rawPayload);
      bodyPayload = {
        runId,
        ...(externalMemberId ? { externalMemberId } : {}),
        cliType,
        rawPayload,
        ...(tokenUsage ? { usage: tokenUsage } : {}),
        ...(currentWork ? { member: { currentWork } } : {}),
      };
    } else {
      bodyPayload = {
        cliType,
        rawPayload,
        ...(runId ? { runId } : {}),
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), resolveHookTimeoutMs(cliType, rawPayload, env));
    try {
      const response = await fetchImpl(target.url, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}`);
      const decision = parseWebhookDecisionResponse(await response.json());
      stdout.write(JSON.stringify(formatCliOutput(cliType, rawPayload, decision)) + "\n");
      return 0;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it hook: ${message.replace(/[\r\n]+/g, " ")}\n`);
    const failClosed = env.SWARM_FAIL_CLOSED === "1";
    let output = {};
    if (failClosed && cliType && rawPayload) {
      const eventName = eventNameFor(cliType, rawPayload);
      if (eventName === "PreToolUse" || eventName === "Stop") {
        output = formatCliOutput(cliType, rawPayload, { action: "block", reason: "Webhook failed" });
      }
    }
    stdout.write(JSON.stringify(output) + "\n");
    return failClosed ? 1 : 0;
  }
}
