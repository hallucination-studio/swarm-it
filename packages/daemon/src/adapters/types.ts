import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { AgentProfile, CliType, NormalizedHookEvent, TeamMember } from "@swarm-it/protocol";

export interface AdapterOptions {
  shimCliPath?: string;
  piHookTemplatePath?: string;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface WakeupCommand {
  command: string;
  args: string[];
  stdinPayload?: string;
}

export type RawPayload = Record<string, unknown>;

export interface CliAdapter {
  readonly cliType: CliType;
  injectHooks(worktreePath: string, options?: AdapterOptions): string;
  buildSpawnSpec(profile: AgentProfile, member: TeamMember, env: NodeJS.ProcessEnv, options?: AdapterOptions): SpawnSpec;
  normalizeEvent(rawPayload: RawPayload): NormalizedHookEvent | null;
  buildWakeupCommand(member: TeamMember, message: string, options?: AdapterOptions): WakeupCommand;
}

export function shimFile(relativePath: string): string {
  const require = createRequire(import.meta.url);
  const manifest = "@swarm-it/shim/package.json";
  try {
    return join(dirname(require.resolve(manifest)), relativePath);
  } catch (error) {
    // The workspace shim exports only "." and its JS entry may still be building.
    if ((error as NodeJS.ErrnoException).code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
    for (const root of require.resolve.paths(manifest) ?? []) {
      const path = join(root, manifest);
      if (existsSync(path)) return join(dirname(realpathSync(path)), relativePath);
    }
    throw error;
  }
}

export function hookCommand(type: "codex" | "agy", options?: AdapterOptions) {
  const path = resolve(options?.shimCliPath ?? shimFile("dist/cli.js"));
  return `node "${path.replace(/["\\$\x60]/g, "\\$&")}" hook ${type}`;
}

export function writeHooks(root: string, directory: string, config: object): string {
  return writeConfigFile(root, directory, "hooks.json", JSON.stringify(config, null, 2) + "\n");
}

export function writeConfigFile(
  root: string, directory: string, filename: string, content: string | Buffer, mode?: number,
): string {
  const dir = join(root, directory);
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Cannot install hooks in a symlinked directory");
  }
  mkdirSync(dir, { recursive: true });
  const path = join(dir, filename);
  const flag = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
  const fd = openSync(path, flag, mode);
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
  return path;
}

export function worktree(member: TeamMember) {
  if (!member.worktreePath) throw new Error("Missing member worktreePath");
  return member.worktreePath;
}

export function sessionId(member: TeamMember) {
  if (!member.nativeSessionId?.trim()) throw new Error("Missing nativeSessionId");
  return member.nativeSessionId;
}

export function record(value: unknown): RawPayload {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RawPayload : {};
}

export function assistantText(value: unknown): string | undefined {
  const entry = record(value);
  const message = record(entry.message);
  const role = message.role ?? entry.role ?? entry.type;
  if (typeof role !== "string" || !/^(assistant|assistant_message|planner_response)$/i.test(role)) return;
  const content = message.content ?? message.text ?? entry.content ?? entry.text ?? entry.message;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(record).filter(block => !block.type || block.type === "text")
      .map(block => block.text).filter(text => typeof text === "string").join("\n") || undefined;
  }
}

export function errorText(error: unknown) {
  if (error == null || error === false) return undefined;
  return typeof error === "string" ? error : JSON.stringify(error);
}
