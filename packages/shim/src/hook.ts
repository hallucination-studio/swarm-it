import { WebhookDecisionSchema, type CliType, type WebhookDecision } from "@swarm-it/protocol";

export type ShimCliType = CliType | "generic";

export interface RunHookCliOptions {
  explicitCliType?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
}

function parseCliType(value?: string): ShimCliType | undefined {
  const type = value?.trim().toLowerCase();
  if (type === "codex" || type === "agy" || type === "pi" || type === "generic") return type;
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

const nonEmpty = (value?: string): string | undefined =>
  value && value.trim().length > 0 ? value : undefined;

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
  const codex = cliType === "codex";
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

export function resolveWebhookUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = env.SWARM_WEBHOOK_URL?.trim();
  if (url) return url;
  const daemonUrl = env.SWARM_DAEMON_URL?.trim();
  const memberId = env.SWARM_MEMBER_ID?.trim();
  if (daemonUrl && memberId) {
    return `${daemonUrl.replace(/\/+$/, "")}/api/webhooks/lifecycle/${encodeURIComponent(memberId)}`;
  }
}

export function resolveHookTimeoutMs(
  cliType: ShimCliType,
  rawPayload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const timeout = Number(env.SWARM_HOOK_TIMEOUT_MS);
  if (Number.isInteger(timeout) && timeout > 0) return timeout;
  const eventName = eventNameFor(cliType, rawPayload);
  return eventName === "Stop" || eventName === "agent_end" ? 60_000 : 15_000;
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
    const url = resolveWebhookUrl(env);
    if (!url) throw new Error("Missing SWARM_WEBHOOK_URL or SWARM_DAEMON_URL and SWARM_MEMBER_ID");
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (env.SWARM_TOKEN) headers.Authorization = `Bearer ${env.SWARM_TOKEN}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), resolveHookTimeoutMs(cliType, rawPayload, env));
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ cliType, rawPayload }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}`);
      const decision = WebhookDecisionSchema.parse(await response.json());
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
