import { resolve } from "node:path";
import { NormalizedHookEventSchema, type RunMember } from "@swarm-it/protocol";
import {
  assistantText, errorText, extractCurrentWork, extractProgress, extractTokenUsage, formatToolWork,
  sessionId, shimFile, worktree,
  type AdapterOptions, type CliAdapter, type CliLaunchConfig, type RawPayload,
} from "./types.js";

export class PiAdapter implements CliAdapter {
  readonly cliType = "pi";

  injectHooks(_worktreePath: string, options?: AdapterOptions) {
    return resolve(options?.piHookTemplatePath ?? shimFile("templates/swarm-pi-hook.ts"));
  }

  buildSpawnSpec(config: CliLaunchConfig, member: RunMember, env: NodeJS.ProcessEnv, options?: AdapterOptions) {
    const cwd = worktree(member);
    return {
      command: config.binaryPath ?? this.cliType,
      cwd,
      args: ["-e", this.injectHooks(cwd, options), ...(config.args ?? [])],
      env: { ...(config.env ?? {}), ...env, SWARM_CLI_TYPE: this.cliType },
    };
  }

  normalizeEvent(raw: RawPayload) {
    const rawEventName = raw.hook_event_name ?? raw.type ?? raw.hookEventName;
    const tokenUsage = extractTokenUsage(raw);
    const progress = extractProgress(raw);
    const common = {
      cliType: this.cliType,
      nativeSessionId: raw.sessionId ?? raw.session_id ?? undefined,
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
    const tool = {
      toolName: raw.toolName, toolInput: raw.input ?? {}, toolUseId: raw.toolCallId ?? undefined,
      cwd: raw.cwd ?? undefined, workspaceCwd: raw.workspaceCwd ?? undefined,
    };
    switch (rawEventName) {
      case "session_start":
        return event({ kind: "session_start", transcriptPath: raw.transcriptPath ?? undefined, cwd: raw.cwd ?? undefined });
      case "agent_start":
        return event(
          { kind: "turn_start", prompt: raw.prompt ?? undefined, turnId: raw.turnId ?? undefined },
          typeof raw.prompt === "string" ? raw.prompt : undefined,
        );
      case "tool_call":
        return event({ kind: "pre_tool_use", ...tool }, formatToolWork(tool.toolName, tool.toolInput));
      case "tool_result":
        return event({
          kind: "post_tool_use", ...tool, toolResponse: raw.content ?? raw.result ?? undefined,
          error: errorText(raw.error ?? (raw.isError ? raw.content ?? "Tool failed" : undefined)),
        });
      case "agent_end": {
        const messages = Array.isArray(raw.messages) ? raw.messages : [];
        const fallbackMsg = [...messages].reverse().map(assistantText).find(Boolean);
        return event(
          {
            kind: "stop", lastAssistantMessage: raw.lastAssistantMessage ?? fallbackMsg,
            error: errorText(raw.error),
          },
          typeof raw.lastAssistantMessage === "string" ? raw.lastAssistantMessage : fallbackMsg,
        );
      }
      default: return null;
    }
  }

  buildWakeupCommand(member: RunMember, message: string, options?: AdapterOptions, config?: CliLaunchConfig) {
    const hookPath = this.injectHooks(member.worktreePath ?? "", options);
    const configArgs = config?.args ?? [];
    if (configArgs.some(a => a === "-p" || a === "--print")) {
      return {
        command: config?.binaryPath ?? "pi",
        args: ["-e", hookPath, "-p", "--session-id", sessionId(member), message],
      };
    }
    return {
      command: config?.binaryPath ?? "pi",
      args: ["--mode", "rpc", "-e", hookPath],
      stdinPayload: JSON.stringify({ type: "prompt", message }) + "\n",
    };
  }
}
