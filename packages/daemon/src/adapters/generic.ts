import { resolve } from "node:path";
import { NormalizedHookEventSchema, type RunMember } from "@swarm-it/protocol";
import {
  errorText, extractCurrentWork, extractProgress, extractTokenUsage, formatToolWork,
  record, sessionId, shimFile, worktree,
  type AdapterOptions, type CliAdapter, type CliLaunchConfig, type RawPayload,
} from "./types.js";

export class GenericAdapter implements CliAdapter {
  readonly cliType = "generic";

  injectHooks(_worktreePath: string, options?: AdapterOptions) {
    return resolve(options?.shimCliPath ?? shimFile("dist/cli.js"));
  }

  buildSpawnSpec(config: CliLaunchConfig, member: RunMember, env: NodeJS.ProcessEnv, _options?: AdapterOptions) {
    const cwd = worktree(member);
    return {
      command: config.binaryPath ?? "sh",
      cwd,
      args: [...(config.args ?? [])],
      env: { ...(config.env ?? {}), ...env, SWARM_CLI_TYPE: this.cliType },
    };
  }

  normalizeEvent(raw: RawPayload) {
    const rawEventName = raw.kind ?? raw.hook_event_name ?? raw.hookEventName ?? raw.event;
    if (typeof rawEventName !== "string") return null;

    const tokenUsage = extractTokenUsage(raw);
    const progress = extractProgress(raw);
    const common = {
      cliType: this.cliType,
      nativeSessionId: raw.nativeSessionId ?? raw.session_id ?? raw.sessionId ?? raw.conversationId ?? undefined,
      rawEventName,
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
      toolName: raw.toolName ?? raw.tool_name ?? call.name,
      toolInput: raw.toolInput ?? raw.tool_input ?? raw.input ?? call.args ?? {},
      toolUseId: raw.toolUseId ?? raw.tool_use_id ?? raw.toolCallId ?? call.id ?? undefined,
      cwd: raw.cwd ?? undefined,
      workspaceCwd: raw.workspaceCwd ?? raw.workspace_cwd ?? undefined,
    };

    switch (rawEventName) {
      case "session_start":
      case "SessionStart":
        return event({
          kind: "session_start",
          transcriptPath: raw.transcriptPath ?? raw.transcript_path ?? undefined,
          cwd: raw.cwd ?? undefined,
          model: raw.model ?? raw.modelName ?? undefined,
        });
      case "turn_start":
      case "UserPromptSubmit":
      case "PreInvocation":
      case "agent_start":
        return event(
          {
            kind: "turn_start",
            prompt: raw.prompt ?? undefined,
            turnId: raw.turnId ?? raw.turn_id ?? undefined,
            invocationNum: typeof raw.invocationNum === "number" ? raw.invocationNum : undefined,
          },
          typeof raw.prompt === "string" ? raw.prompt : undefined,
        );
      case "pre_tool_use":
      case "PreToolUse":
      case "tool_call":
        return event(
          {
            kind: "pre_tool_use",
            ...tool,
            reviewOnly: raw.reviewOnly ?? raw.review_only ?? undefined,
          },
          formatToolWork(tool.toolName, tool.toolInput),
        );
      case "post_tool_use":
      case "PostToolUse":
      case "tool_result":
        return event({
          kind: "post_tool_use",
          ...tool,
          toolResponse: raw.toolResponse ?? raw.tool_response ?? raw.toolResult ?? raw.result ?? raw.content ?? undefined,
          error: errorText(raw.error),
        });
      case "stop":
      case "Stop":
      case "agent_end": {
        const msg = raw.lastAssistantMessage ?? raw.last_assistant_message ?? undefined;
        return event(
          {
            kind: "stop",
            transcriptPath: raw.transcriptPath ?? raw.transcript_path ?? undefined,
            lastAssistantMessage: msg,
            stopHookActive: raw.stopHookActive ?? raw.stop_hook_active ?? undefined,
            terminationReason: raw.terminationReason ?? undefined,
            continuationActive: raw.continuationActive ?? undefined,
            error: errorText(raw.error),
            turnId: raw.turnId ?? raw.turn_id ?? undefined,
          },
          typeof msg === "string" ? msg : undefined,
        );
      }
      case "session_end":
      case "SessionEnd":
        return event({ kind: "session_end", reason: raw.reason ?? undefined });
      case "interrupt":
      case "Interrupt":
        return event({ kind: "interrupt", reason: raw.reason ?? undefined });
      default:
        return null;
    }
  }

  buildWakeupCommand(member: RunMember, message: string, _options?: AdapterOptions, config?: CliLaunchConfig) {
    return {
      command: config?.binaryPath ?? "sh",
      args: [...(config?.args ?? []), sessionId(member)],
      stdinPayload: message + "\n",
    };
  }
}
