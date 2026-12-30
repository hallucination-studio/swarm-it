import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { NormalizedHookEventSchema, type RunMember } from "@swarm-it/protocol";
import {
  errorText,
  extractCurrentWork,
  extractProgress,
  extractTokenUsage,
  formatToolWork,
  hookCommand,
  record,
  sessionId,
  worktree,
  writeHooks,
  type AdapterOptions,
  type CliAdapter,
  type CliLaunchConfig,
  type RawPayload,
} from "./types.js";

function resolveGitCommonDir(worktreePath: string): string | null {
  if (!existsSync(join(worktreePath, ".git"))) return null;
  try {
    const common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: worktreePath,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
      encoding: "utf8",
    }).trim();
    if (!common) return null;
    return realpathSync(resolve(worktreePath, common));
  } catch {
    return null;
  }
}

export class DshAdapter implements CliAdapter {
  readonly cliType = "dsh";

  injectHooks(worktreePath: string, options?: AdapterOptions) {
    const hooks = [{ type: "command", command: hookCommand(this.cliType, options) }];
    const hooksConfig = {
      hooks: {
        SessionStart: [{ hooks }],
        UserPromptSubmit: [{ hooks }],
        PreToolUse: [{ matcher: "*", hooks }],
        PostToolUse: [{ matcher: "*", hooks }],
        Stop: [{ hooks }],
      },
    };
    return writeHooks(worktreePath, ".codex", hooksConfig);
  }

  buildSpawnSpec(config: CliLaunchConfig, member: RunMember, env: NodeJS.ProcessEnv, _options?: AdapterOptions) {
    const cwd = worktree(member);
    const baseArgs = [...(config.args ?? [])];
    const gitCommonDir = resolveGitCommonDir(cwd);
    const needsGitDir =
      gitCommonDir &&
      gitCommonDir !== resolve(cwd, ".git") &&
      (baseArgs.includes("headless") || baseArgs.includes("workspace-write")) &&
      !baseArgs.includes("--add-dir");
    const extraGitArgs = needsGitDir ? ["--add-dir", gitCommonDir] : [];
    return {
      command: config.binaryPath ?? this.cliType,
      cwd,
      args: [...baseArgs, ...extraGitArgs],
      env: { ...(config.env ?? {}), ...env, SWARM_CLI_TYPE: this.cliType },
    };
  }

  normalizeEvent(raw: RawPayload) {
    const rawEventName = raw.hook_event_name ?? raw.hookEventName ?? raw.kind ?? raw.event;
    if (typeof rawEventName !== "string") return null;

    const tokenUsage = extractTokenUsage(raw);
    const progress = extractProgress(raw);
    const model = typeof raw.model === "string"
      ? raw.model
      : typeof raw.modelName === "string"
        ? raw.modelName
        : undefined;
    const common = {
      cliType: this.cliType,
      nativeSessionId:
        (raw.session_id ?? raw.sessionId ?? raw.nativeSessionId ?? raw.conversationId ?? undefined) as
          | string
          | undefined,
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
      toolName: raw.tool_name ?? raw.toolName ?? call.name,
      toolInput: raw.tool_input ?? raw.toolInput ?? raw.input ?? call.args ?? {},
      toolUseId: (raw.tool_use_id ?? raw.toolUseId ?? call.id ?? undefined) as string | undefined,
      cwd: raw.cwd ?? undefined,
      workspaceCwd: raw.workspace_cwd ?? raw.workspaceCwd ?? undefined,
    };

    switch (rawEventName) {
      case "SessionStart":
      case "session_start":
        return event({
          kind: "session_start",
          transcriptPath: (raw.transcript_path ?? raw.transcriptPath ?? undefined) as string | undefined,
          cwd: raw.cwd ?? undefined,
          model,
        });
      case "UserPromptSubmit":
      case "turn_start":
        return event(
          {
            kind: "turn_start",
            prompt: raw.prompt ?? undefined,
            turnId: (raw.turn_id ?? raw.turnId ?? undefined) as string | undefined,
          },
          typeof raw.prompt === "string" ? raw.prompt : undefined,
        );
      case "PreToolUse":
      case "pre_tool_use":
        return event(
          {
            kind: "pre_tool_use",
            ...tool,
            reviewOnly: raw.review_only == null ? undefined : Boolean(raw.review_only),
          },
          formatToolWork(tool.toolName, tool.toolInput),
        );
      case "PostToolUse":
      case "post_tool_use":
        return event({
          kind: "post_tool_use",
          ...tool,
          toolResponse: raw.tool_response ?? raw.toolResponse ?? raw.result ?? undefined,
          error: errorText(raw.error),
        });
      case "Stop":
      case "stop": {
        const lastMsg = raw.last_assistant_message ?? raw.lastAssistantMessage ?? undefined;
        return event(
          {
            kind: "stop",
            transcriptPath: (raw.transcript_path ?? raw.transcriptPath ?? undefined) as string | undefined,
            turnId: (raw.turn_id ?? raw.turnId ?? undefined) as string | undefined,
            lastAssistantMessage: lastMsg,
            stopHookActive: (raw.stop_hook_active ?? raw.stopHookActive ?? undefined) as boolean | undefined,
            error: errorText(raw.error),
          },
          typeof lastMsg === "string" ? lastMsg : undefined,
        );
      }
      case "SessionEnd":
      case "session_end":
        return event({ kind: "session_end", reason: raw.reason ?? undefined });
      case "Interrupt":
      case "interrupt":
        return event({ kind: "interrupt", reason: raw.reason ?? undefined });
      default:
        return null;
    }
  }

  buildWakeupCommand(member: RunMember, message: string, _options?: AdapterOptions, config?: CliLaunchConfig) {
    const thread = sessionId(member);
    if (!config) {
      return {
        command: "dsh",
        args: ["--profile", "headless", "--session-id", thread, message],
      };
    }
    const configArgs = config.args ?? [];
    const preserved: string[] = [];
    for (let i = 0; i < configArgs.length; i++) {
      const arg = configArgs[i]!;
      if (arg === "--session-id") {
        i++;
        continue;
      }
      if (arg.startsWith("--session-id=")) continue;
      preserved.push(arg);
    }
    const hasProfile = preserved.includes("--profile") || preserved[0] === "headless";
    const prefix = hasProfile ? [] : ["--profile", "headless"];
    return {
      command: config.binaryPath ?? "dsh",
      args: [...prefix, ...preserved, "--session-id", thread, message],
    };
  }
}
