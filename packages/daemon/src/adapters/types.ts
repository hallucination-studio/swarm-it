import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type {
  CliType,
  NormalizedHookEvent,
  ProgressInput,
  RunMember,
  TokenUsageInput,
} from "@swarm-it/protocol";

export interface AdapterOptions {
  shimCliPath?: string;
  piHookTemplatePath?: string;
}

export interface CliLaunchConfig {
  cliType: CliType;
  binaryPath?: string;
  args?: string[];
  env?: Record<string, string>;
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
  buildSpawnSpec(config: CliLaunchConfig, member: RunMember, env: NodeJS.ProcessEnv, options?: AdapterOptions): SpawnSpec;
  normalizeEvent(rawPayload: RawPayload): NormalizedHookEvent | null;
  buildWakeupCommand(
    member: RunMember,
    message: string,
    options?: AdapterOptions,
    config?: CliLaunchConfig,
  ): WakeupCommand;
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

export function hookCommand(type: "codex" | "agy" | "dsh" | "generic", options?: AdapterOptions) {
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

export function worktree(member: RunMember) {
  if (!member.worktreePath) throw new Error("Missing member worktreePath");
  return member.worktreePath;
}

export function sessionId(member: RunMember) {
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

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

function nonNegNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function truncateWork(text: unknown, maxLength = 160): string | undefined {
  if (typeof text !== "string") return undefined;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxLength) return normalized;
  return normalized.slice(0, maxLength - 1) + "…";
}

export function formatToolWork(toolName: unknown, toolInput: unknown): string | undefined {
  if (typeof toolName !== "string" || !toolName.trim()) return undefined;
  const input = record(toolInput);
  const target = [
    input.path, input.Path, input.file_path, input.filePath, input.TargetFile,
    input.targetFile, input.target_file, input.AbsolutePath, input.absolutePath,
    input.command, input.cmd, input.CommandLine, input.commandLine, input.command_line,
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0);
  return target
    ? truncateWork(`Running ${toolName}: ${target}`)
    : truncateWork(`Running ${toolName}`);
}

export function extractTokenUsage(raw: RawPayload): TokenUsageInput | undefined {
  const metrics = record(raw.metrics);
  const source = record(raw.usage ?? raw.token_usage ?? raw.tokenUsage ?? metrics.tokens);
  if (!Object.keys(source).length) return undefined;

  const inputTokens = nonNegInt(source.inputTokens ?? source.input_tokens ?? source.promptTokens ?? source.prompt_tokens);
  const outputTokens = nonNegInt(source.outputTokens ?? source.output_tokens ?? source.completionTokens ?? source.completion_tokens);
  const cacheReadTokens = nonNegInt(
    source.cacheReadTokens ?? source.cache_read_tokens ?? source.cache_read_input_tokens ?? source.cachedTokens ?? source.cached_tokens,
  );
  const cacheWriteTokens = nonNegInt(
    source.cacheWriteTokens ?? source.cache_write_tokens ?? source.cache_creation_input_tokens,
  );
  const totalTokens = nonNegInt(source.totalTokens ?? source.total_tokens);
  const mode = source.mode === "cumulative" || source.mode === "delta" ? source.mode : undefined;

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(totalTokens !== undefined && { totalTokens }),
    ...(mode !== undefined && { mode }),
  };
}

export function extractProgress(raw: RawPayload): ProgressInput | undefined {
  const source = record(raw.progress);
  const completed = nonNegInt(source.completed ?? raw.completedWorkItems ?? raw.completed_work_items);
  const total = nonNegInt(source.total ?? raw.totalWorkItems ?? raw.total_work_items);
  const rawPct = nonNegNum(source.progressPct ?? source.progress_pct ?? source.pct ?? raw.progressPct ?? raw.progress_pct);
  const progressPct = rawPct !== undefined ? Math.min(100, Math.max(0, rawPct)) : undefined;
  if (completed === undefined && total === undefined && progressPct === undefined) return undefined;
  return {
    ...(completed !== undefined && { completed }),
    ...(total !== undefined && { total }),
    ...(progressPct !== undefined && { progressPct }),
  };
}

export function extractCurrentWork(raw: RawPayload, fallback?: string): string | undefined {
  return truncateWork(raw.currentWork ?? raw.current_work) ?? truncateWork(fallback);
}
