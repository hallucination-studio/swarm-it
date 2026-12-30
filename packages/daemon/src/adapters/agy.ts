import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { NormalizedHookEventSchema, type RunMember, type TokenUsageInput } from "@swarm-it/protocol";
import {
  assistantText, errorText, extractCurrentWork, extractProgress, extractTokenUsage, formatToolWork,
  hookCommand, record, sessionId, worktree, writeHooks,
  type AdapterOptions, type CliAdapter, type CliLaunchConfig, type RawPayload,
} from "./types.js";

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

function resolveAgyTranscriptPath(transcriptPath: unknown, conversationId: unknown): string | undefined {
  if (typeof transcriptPath === "string" && transcriptPath.trim()) {
    return transcriptPath.trim();
  }
  if (
    typeof conversationId === "string" &&
    /^[a-zA-Z0-9_-]{8,80}$/.test(conversationId.trim())
  ) {
    for (const appDir of ["antigravity-cli", "antigravity"]) {
      const candidate = join(
        homedir(),
        ".gemini",
        appDir,
        "brain",
        conversationId.trim(),
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export function extractAgyTranscriptTelemetry(
  transcriptPath: unknown,
  conversationId?: unknown,
): {
  tokenUsage?: TokenUsageInput;
  lastAssistantMessage?: string;
  model?: string;
} {
  const resolved = resolveAgyTranscriptPath(transcriptPath, conversationId);
  if (!resolved) return {};
  let lines: string[];
  try {
    lines = readFileSync(resolved, "utf8").split("\n");
  } catch {
    return {};
  }

  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let hasPlannerUsage = false;
  let model: string | undefined;
  let lastAssistantMessage: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    let entry: RawPayload;
    try {
      entry = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (entry.type === "PLANNER_RESPONSE") {
      const inTok = nonNegInt(entry.input_tokens);
      const cacheTok = nonNegInt(entry.cache_read_tokens);
      const outTok = nonNegInt(entry.output_tokens);
      if (inTok !== undefined || cacheTok !== undefined || outTok !== undefined) {
        hasPlannerUsage = true;
        inputTokens += inTok ?? 0;
        cacheReadTokens += cacheTok ?? 0;
        outputTokens += outTok ?? 0;
      }
      if (typeof entry.model === "string" && entry.model.trim()) {
        model = entry.model.trim();
      }
    }
    const text = assistantText(entry);
    if (text) lastAssistantMessage = text;
  }

  const tokenUsage: TokenUsageInput | undefined = hasPlannerUsage
    ? {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        totalTokens: inputTokens + cacheReadTokens + outputTokens,
        mode: "cumulative",
      }
    : undefined;

  return { tokenUsage, lastAssistantMessage, model };
}

export class AgyAdapter implements CliAdapter {
  readonly cliType = "agy";

  injectHooks(worktreePath: string, options?: AdapterOptions) {
    const command = hookCommand(this.cliType, options);
    const hooks = [{ type: "command", command, timeout: 30 }];
    return writeHooks(worktreePath, ".agents", {
      "swarm-it": {
        enabled: true,
        SessionStart: hooks,
        PreInvocation: hooks,
        PreToolUse: [{ matcher: "*", hooks }],
        PostToolUse: [{ matcher: "*", hooks }],
        Stop: [{ type: "command", command, timeout: 60 }],
      },
    });
  }

  buildSpawnSpec(config: CliLaunchConfig, member: RunMember, env: NodeJS.ProcessEnv, _options?: AdapterOptions) {
    return {
      command: config.binaryPath ?? this.cliType,
      cwd: worktree(member),
      args: [...(config.args ?? [])],
      env: { ...(config.env ?? {}), ...env, SWARM_CLI_TYPE: this.cliType },
    };
  }

  normalizeEvent(raw: RawPayload) {
    const rawEventName = raw.hookEventName;
    const needsTranscript =
      rawEventName === "PreToolUse" || rawEventName === "PostToolUse" || rawEventName === "Stop";
    const transcript = needsTranscript
      ? extractAgyTranscriptTelemetry(raw.transcriptPath, raw.conversationId ?? raw.sessionId)
      : {};
    const tokenUsage = extractTokenUsage(raw) ?? transcript.tokenUsage;
    const progress = extractProgress(raw);
    const model = typeof raw.modelName === "string"
      ? raw.modelName
      : typeof raw.model === "string"
        ? raw.model
        : transcript.model;
    const common = {
      cliType: this.cliType,
      nativeSessionId: raw.conversationId ?? raw.sessionId ?? undefined,
      rawEventName,
      ...(model !== undefined && { model }),
      ...(tokenUsage !== undefined && { tokenUsage }),
      ...(progress !== undefined && { progress }),
    };
    const event = (fields: RawPayload, fallbackWork?: string) => {
      const currentWork = extractCurrentWork(raw, fallbackWork);
      return NormalizedHookEventSchema.parse({
        ...common,
        ...(currentWork !== undefined && { currentWork }),
        ...fields,
      });
    };
    const call = record(raw.toolCall);
    const tool = {
      toolName: call.name, toolInput: call.args ?? {}, toolUseId: call.id ?? undefined,
      cwd: raw.cwd ?? undefined, workspaceCwd: raw.workspaceCwd ?? undefined,
    };
    switch (rawEventName) {
      case "SessionStart":
        return event({
          kind: "session_start", transcriptPath: raw.transcriptPath ?? undefined,
          cwd: raw.cwd ?? undefined, model: raw.modelName ?? raw.model ?? undefined,
        });
      case "PreInvocation":
        if (raw.invocationNum !== 0) return null;
        return event(
          {
            kind: "turn_start", prompt: raw.prompt ?? undefined,
            invocationNum: raw.invocationNum, turnId: raw.turnId ?? undefined,
          },
          typeof raw.prompt === "string" ? raw.prompt : undefined,
        );
      case "PreToolUse":
        return event({ kind: "pre_tool_use", ...tool }, formatToolWork(tool.toolName, tool.toolInput));
      case "PostToolUse":
        return event({
          kind: "post_tool_use", ...tool, toolResponse: raw.toolResponse ?? raw.toolResult ?? undefined,
          error: errorText(raw.error),
        });
      case "Stop": {
        const lastMsg = typeof raw.lastAssistantMessage === "string"
          ? raw.lastAssistantMessage
          : transcript.lastAssistantMessage;
        return event(
          {
            kind: "stop", transcriptPath: raw.transcriptPath ?? undefined,
            lastAssistantMessage: raw.lastAssistantMessage ?? lastMsg,
            terminationReason: raw.terminationReason ?? undefined, continuationActive: raw.continuationActive ?? undefined,
            error: errorText(raw.error), turnId: raw.turnId ?? undefined,
          },
          lastMsg,
        );
      }
      default: return null;
    }
  }

  buildWakeupCommand(member: RunMember, message: string, _options?: AdapterOptions, config?: CliLaunchConfig) {
    const thread = sessionId(member);
    if (!config) {
      return {
        command: "agy",
        args: ["--conversation", thread, "-p", message],
      };
    }
    const configArgs = config.args ?? [];
    const preserved: string[] = [];
    for (let i = 0; i < configArgs.length; i++) {
      const arg = configArgs[i]!;
      if (arg === "--new-project" || arg === "-c" || arg === "--continue" || arg === "--print") continue;
      if (
        arg === "-p" || arg === "--prompt" || arg === "-i" || arg === "--prompt-interactive"
        || arg === "--conversation" || arg === "--resume" || arg === "-r"
      ) {
        i++;
        continue;
      }
      if (
        arg.startsWith("--conversation=") || arg.startsWith("--resume=")
        || arg.startsWith("--prompt=")
      ) continue;
      preserved.push(arg);
    }
    return {
      command: config.binaryPath ?? "agy",
      args: [...preserved, "--conversation", thread, "-p", message],
    };
  }
}
