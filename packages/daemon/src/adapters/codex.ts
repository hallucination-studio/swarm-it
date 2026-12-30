import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { NormalizedHookEventSchema, type RunMember, type TokenUsageInput } from "@swarm-it/protocol";
import {
  errorText, extractCurrentWork, extractProgress, extractTokenUsage, formatToolWork,
  hookCommand, record, sessionId, worktree, writeHooks,
  type AdapterOptions, type CliAdapter, type CliLaunchConfig, type RawPayload,
} from "./types.js";

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

export function extractCodexTranscriptTelemetry(transcriptPath: unknown): {
  tokenUsage?: TokenUsageInput;
  lastAssistantMessage?: string;
  model?: string;
} {
  if (typeof transcriptPath !== "string" || !transcriptPath.trim()) return {};
  let lines: string[];
  try {
    lines = readFileSync(transcriptPath, "utf8").split("\n");
  } catch {
    return {};
  }
  let tokenUsage: TokenUsageInput | undefined;
  let lastAssistantMessage: string | undefined;
  let model: string | undefined;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    let entry: RawPayload;
    try {
      entry = record(JSON.parse(line));
    } catch {
      continue;
    }
    const payload = record(entry.payload);
    if (!tokenUsage && entry.type === "event_msg" && payload.type === "token_count") {
      const info = record(payload.info);
      const total = record(info.total_token_usage);
      const rawInput = nonNegInt(total.input_tokens);
      const cached = nonNegInt(total.cached_input_tokens) ?? 0;
      const cacheWrite = nonNegInt(total.cache_write_input_tokens) ?? 0;
      const output = nonNegInt(total.output_tokens);
      const tot = nonNegInt(total.total_tokens);
      if (rawInput !== undefined || output !== undefined || tot !== undefined) {
        const uncachedInput = rawInput !== undefined ? Math.max(0, rawInput - cached) : 0;
        tokenUsage = {
          inputTokens: uncachedInput,
          outputTokens: output ?? 0,
          cacheReadTokens: cached,
          cacheWriteTokens: cacheWrite,
          totalTokens: tot ?? (uncachedInput + (output ?? 0) + cached + cacheWrite),
          mode: "cumulative",
        };
      }
    }
    if (!model && entry.type === "token_usage_record" && typeof payload.model === "string") {
      model = payload.model;
    }
    if (
      !lastAssistantMessage &&
      entry.type === "event_msg" &&
      payload.type === "task_complete" &&
      typeof payload.last_agent_message === "string"
    ) {
      lastAssistantMessage = payload.last_agent_message;
    }
    if (tokenUsage && model && lastAssistantMessage) break;
  }
  return { tokenUsage, lastAssistantMessage, model };
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function trustedProjects(worktreePath: string) {
  const projects = new Set([safeRealpath(worktreePath)]);
  if (existsSync(join(worktreePath, ".git"))) {
    try {
      const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
        cwd: worktreePath, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8",
      });
      projects.add(dirname(realpathSync(resolve(worktreePath, commonDir.trim()))));
    } catch {
      // Keep worktree trust even when Git cannot resolve the common directory.
    }
  }
  return projects;
}

function trustOverrides(worktreePath: string): string[] {
  const entries = [...trustedProjects(worktreePath)]
    .map(project => `${JSON.stringify(project)} = { trust_level = "trusted" }`)
    .join(", ");
  return entries ? ["-c", `projects={ ${entries} }`] : [];
}

export class CodexAdapter implements CliAdapter {
  readonly cliType = "codex";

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
    const primaryPath = writeHooks(worktreePath, ".codex", hooksConfig);
    const canonicalWorktree = safeRealpath(worktreePath);
    for (const project of trustedProjects(worktreePath)) {
      if (project !== canonicalWorktree) {
        writeHooks(project, ".codex", hooksConfig);
      }
    }
    return primaryPath;
  }

  buildSpawnSpec(config: CliLaunchConfig, member: RunMember, env: NodeJS.ProcessEnv, _options?: AdapterOptions) {
    const cwd = worktree(member);
    return {
      command: config.binaryPath ?? this.cliType,
      cwd,
      args: [
        "--enable", "hooks", "--dangerously-bypass-hook-trust",
        ...trustOverrides(cwd), "-C", cwd, ...(config.args ?? []),
      ],
      env: { ...(config.env ?? {}), ...env, SWARM_CLI_TYPE: this.cliType },
    };
  }

  normalizeEvent(raw: RawPayload) {
    const rawEventName = raw.hook_event_name;
    const needsTranscript =
      rawEventName === "PreToolUse" ||
      rawEventName === "PostToolUse" ||
      rawEventName === "Stop" ||
      rawEventName === "SessionEnd";
    const transcript = needsTranscript
      ? extractCodexTranscriptTelemetry(raw.transcript_path)
      : {};
    const tokenUsage = extractTokenUsage(raw) ?? transcript.tokenUsage;
    const progress = extractProgress(raw);
    const model = typeof raw.model === "string" ? raw.model : transcript.model;
    const common = {
      cliType: this.cliType,
      nativeSessionId: raw.session_id ?? undefined,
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
    const tool = {
      toolName: raw.tool_name, toolInput: raw.tool_input ?? {}, toolUseId: raw.tool_use_id ?? undefined,
      cwd: raw.cwd ?? undefined, workspaceCwd: raw.workspace_cwd ?? undefined,
    };
    switch (rawEventName) {
      case "SessionStart":
        return event({
          kind: "session_start", transcriptPath: raw.transcript_path ?? undefined,
          cwd: raw.cwd ?? undefined, model: raw.model ?? undefined,
        });
      case "UserPromptSubmit":
        return event(
          { kind: "turn_start", prompt: raw.prompt ?? undefined, turnId: raw.turn_id ?? undefined },
          typeof raw.prompt === "string" ? raw.prompt : undefined,
        );
      case "PreToolUse":
        return event(
          {
            kind: "pre_tool_use", ...tool, reviewOnly: raw.review_only == null ? undefined : Boolean(raw.review_only),
          },
          formatToolWork(tool.toolName, tool.toolInput),
        );
      case "PostToolUse":
        return event({
          kind: "post_tool_use", ...tool, toolResponse: raw.tool_response ?? undefined, error: errorText(raw.error),
        });
      case "Stop": {
        const lastMsg = typeof raw.last_assistant_message === "string"
          ? raw.last_assistant_message
          : transcript.lastAssistantMessage;
        return event(
          {
            kind: "stop", transcriptPath: raw.transcript_path ?? undefined, turnId: raw.turn_id ?? undefined,
            lastAssistantMessage: raw.last_assistant_message ?? lastMsg, stopHookActive: raw.stop_hook_active ?? undefined,
          },
          lastMsg,
        );
      }
      case "SessionEnd": return event({ kind: "session_end", reason: raw.reason ?? undefined });
      case "Interrupt": return event({ kind: "interrupt", reason: raw.reason ?? undefined });
      default: return null;
    }
  }

  buildWakeupCommand(member: RunMember, message: string, _options?: AdapterOptions, config?: CliLaunchConfig) {
    const cwd = worktree(member);
    const thread = sessionId(member);
    if (!config) {
      return {
        command: "codex",
        args: ["queue", "--thread", thread, "--message", message, "--resume", "-C", cwd],
      };
    }

    const configArgs = config.args ?? [];
    const binaryPath = config.binaryPath ?? this.cliType;
    const topLevel = [
      "--enable", "hooks", "--dangerously-bypass-hook-trust",
      ...trustOverrides(cwd), "-C", cwd,
    ];
    const positional = thread.startsWith("-") || message.startsWith("-")
      ? ["--", thread, message]
      : [thread, message];
    if (configArgs.includes("exec")) {
      const filteredExecFlags: string[] = [];
      for (let i = 0; i < configArgs.length; i++) {
        const arg = configArgs[i];
        if (
          arg === "exec" || arg === "resume" || arg === "--ephemeral" ||
          arg === "--trust" || arg === "--skip-git-repo-check" ||
          arg === "--worktree" || arg === "--approve-for-me"
        ) continue;
        if (arg === "-s" || arg === "--sandbox" || arg === "--color") {
          i++;
          continue;
        }
        if (arg.startsWith("--sandbox=") || arg.startsWith("-s=") || arg.startsWith("--color=")) continue;
        filteredExecFlags.push(arg);
      }
      return {
        command: binaryPath,
        args: [...topLevel, "exec", "resume", ...filteredExecFlags, ...positional],
      };
    }

    const interactiveArgs = configArgs.filter(arg => arg !== "resume");
    return {
      command: binaryPath,
      args: [...topLevel, ...interactiveArgs, "resume", ...positional],
    };
  }
}
