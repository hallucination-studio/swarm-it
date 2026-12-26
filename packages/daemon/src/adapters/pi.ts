import { resolve } from "node:path";
import { NormalizedHookEventSchema, type AgentProfile, type TeamMember } from "@swarm-it/protocol";
import {
  assistantText, errorText, shimFile, worktree,
  type AdapterOptions, type CliAdapter, type RawPayload,
} from "./types.js";

export class PiAdapter implements CliAdapter {
  readonly cliType = "pi";

  injectHooks(_worktreePath: string, options?: AdapterOptions) {
    return resolve(options?.piHookTemplatePath ?? shimFile("templates/swarm-pi-hook.ts"));
  }

  buildSpawnSpec(profile: AgentProfile, member: TeamMember, env: NodeJS.ProcessEnv, options?: AdapterOptions) {
    const cwd = worktree(member);
    return {
      command: profile.binaryPath, cwd, args: ["-e", this.injectHooks(cwd, options), ...profile.args],
      env: { ...profile.env, ...env, SWARM_CLI_TYPE: this.cliType },
    };
  }

  normalizeEvent(raw: RawPayload) {
    const rawEventName = raw.hook_event_name ?? raw.type ?? raw.hookEventName;
    const common = { cliType: this.cliType, nativeSessionId: raw.sessionId ?? raw.session_id ?? undefined, rawEventName };
    const event = (fields: RawPayload) => NormalizedHookEventSchema.parse({ ...common, ...fields });
    const tool = {
      toolName: raw.toolName, toolInput: raw.input ?? {}, toolUseId: raw.toolCallId ?? undefined,
      cwd: raw.cwd ?? undefined, workspaceCwd: raw.workspaceCwd ?? undefined,
    };
    switch (rawEventName) {
      case "session_start":
        return event({ kind: "session_start", transcriptPath: raw.transcriptPath ?? undefined, cwd: raw.cwd ?? undefined });
      case "agent_start":
        return event({ kind: "turn_start", prompt: raw.prompt ?? undefined, turnId: raw.turnId ?? undefined });
      case "tool_call": return event({ kind: "pre_tool_use", ...tool });
      case "tool_result":
        return event({
          kind: "post_tool_use", ...tool, toolResponse: raw.content ?? raw.result ?? undefined,
          error: errorText(raw.error ?? (raw.isError ? raw.content ?? "Tool failed" : undefined)),
        });
      case "agent_end": {
        const messages = Array.isArray(raw.messages) ? raw.messages : [];
        return event({
          kind: "stop", lastAssistantMessage: raw.lastAssistantMessage ??
            [...messages].reverse().map(assistantText).find(Boolean), error: errorText(raw.error),
        });
      }
      default: return null;
    }
  }

  buildWakeupCommand(member: TeamMember, message: string, options?: AdapterOptions) {
    return {
      command: "pi", args: ["--mode", "rpc", "-e", this.injectHooks(member.worktreePath ?? "", options)],
      stdinPayload: JSON.stringify({ type: "prompt", message }) + "\n",
    };
  }
}
