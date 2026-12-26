import { readFileSync } from "node:fs";
import { NormalizedHookEventSchema, type AgentProfile, type TeamMember } from "@swarm-it/protocol";
import {
  assistantText, errorText, hookCommand, record, sessionId, worktree, writeHooks,
  type AdapterOptions, type CliAdapter, type RawPayload,
} from "./types.js";

function lastAssistantMessage(path: unknown): string | undefined {
  if (typeof path !== "string") return;
  let lines: string[];
  try {
    lines = readFileSync(path, "utf8").split("\n");
  } catch {
    return;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    try {
      const text = assistantText(JSON.parse(lines[i]));
      if (text) return text;
    } catch {
      // A transcript may still be receiving its final line.
    }
  }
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

  buildSpawnSpec(profile: AgentProfile, member: TeamMember, env: NodeJS.ProcessEnv, _options?: AdapterOptions) {
    return {
      command: profile.binaryPath, cwd: worktree(member), args: [...profile.args],
      env: { ...profile.env, ...env, SWARM_CLI_TYPE: this.cliType },
    };
  }

  normalizeEvent(raw: RawPayload) {
    const rawEventName = raw.hookEventName;
    const common = { cliType: this.cliType, nativeSessionId: raw.conversationId ?? raw.sessionId ?? undefined, rawEventName };
    const event = (fields: RawPayload) => NormalizedHookEventSchema.parse({ ...common, ...fields });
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
        return event({
          kind: "turn_start", prompt: raw.prompt ?? undefined,
          invocationNum: raw.invocationNum, turnId: raw.turnId ?? undefined,
        });
      case "PreToolUse": return event({ kind: "pre_tool_use", ...tool });
      case "PostToolUse":
        return event({
          kind: "post_tool_use", ...tool, toolResponse: raw.toolResponse ?? raw.toolResult ?? undefined,
          error: errorText(raw.error),
        });
      case "Stop":
        return event({
          kind: "stop", transcriptPath: raw.transcriptPath ?? undefined,
          lastAssistantMessage: raw.lastAssistantMessage ?? lastAssistantMessage(raw.transcriptPath),
          terminationReason: raw.terminationReason ?? undefined, continuationActive: raw.continuationActive ?? undefined,
          error: errorText(raw.error), turnId: raw.turnId ?? undefined,
        });
      default: return null;
    }
  }

  buildWakeupCommand(member: TeamMember, message: string, _options?: AdapterOptions) {
    return { command: "agy", args: ["--conversation", sessionId(member), "-p", message] };
  }
}
