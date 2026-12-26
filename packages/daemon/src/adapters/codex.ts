import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { NormalizedHookEventSchema, type AgentProfile, type TeamMember } from "@swarm-it/protocol";
import {
  errorText, hookCommand, sessionId, worktree, writeConfigFile, writeHooks,
  type AdapterOptions, type CliAdapter, type RawPayload,
} from "./types.js";

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function getCodexHomeDir(worktreePath: string): string {
  const id = createHash("sha256").update(safeRealpath(worktreePath)).digest("hex").slice(0, 16);
  return join(tmpdir(), "swarm-it-codex-home", id);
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

function seedAuth(codexHome: string) {
  const source = join(homedir(), ".codex", "auth.json");
  const target = join(codexHome, "auth.json");
  if (!existsSync(source) || lstatSync(target, { throwIfNoEntry: false })) return;

  const content = readFileSync(source);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(target, flags, 0o600);
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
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
    const hooksPath = writeHooks(worktreePath, ".codex", hooksConfig);
    const codexHome = getCodexHomeDir(worktreePath);
    writeConfigFile(codexHome, ".", "hooks.json", JSON.stringify(hooksConfig, null, 2) + "\n");
    let config = "[features]\nhooks = true\n";
    for (const project of trustedProjects(worktreePath)) {
      config += `\n[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`;
    }
    writeConfigFile(codexHome, ".", "config.toml", config);
    seedAuth(codexHome);
    return hooksPath;
  }

  buildSpawnSpec(profile: AgentProfile, member: TeamMember, env: NodeJS.ProcessEnv, _options?: AdapterOptions) {
    const cwd = worktree(member);
    return {
      command: profile.binaryPath, cwd,
      args: ["--enable", "hooks", "--dangerously-bypass-hook-trust", "-C", cwd, ...profile.args],
      env: { ...profile.env, ...env, SWARM_CLI_TYPE: this.cliType },
    };
  }

  normalizeEvent(raw: RawPayload) {
    const rawEventName = raw.hook_event_name;
    const common = { cliType: this.cliType, nativeSessionId: raw.session_id ?? undefined, rawEventName };
    const event = (fields: RawPayload) => NormalizedHookEventSchema.parse({ ...common, ...fields });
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
        return event({ kind: "turn_start", prompt: raw.prompt ?? undefined, turnId: raw.turn_id ?? undefined });
      case "PreToolUse":
        return event({
          kind: "pre_tool_use", ...tool, reviewOnly: raw.review_only == null ? undefined : Boolean(raw.review_only),
        });
      case "PostToolUse":
        return event({
          kind: "post_tool_use", ...tool, toolResponse: raw.tool_response ?? undefined, error: errorText(raw.error),
        });
      case "Stop":
        return event({
          kind: "stop", transcriptPath: raw.transcript_path ?? undefined, turnId: raw.turn_id ?? undefined,
          lastAssistantMessage: raw.last_assistant_message ?? undefined, stopHookActive: raw.stop_hook_active ?? undefined,
        });
      case "SessionEnd": return event({ kind: "session_end", reason: raw.reason ?? undefined });
      case "Interrupt": return event({ kind: "interrupt", reason: raw.reason ?? undefined });
      default: return null;
    }
  }

  buildWakeupCommand(member: TeamMember, message: string, _options?: AdapterOptions) {
    return {
      command: "codex",
      args: ["queue", "--thread", sessionId(member), "--message", message, "--resume", "-C", worktree(member)],
    };
  }
}
