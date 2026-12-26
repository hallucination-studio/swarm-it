import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { CapabilityTier, CliType, MemberRole, WebhookDecision } from "@swarm-it/protocol";
import picomatch from "picomatch";
import { git, statusFiles, type GitOptions } from "../worktree/manager.js";

type ToolInput = Record<string, unknown>;

export interface GuardInput {
  role: MemberRole;
  tier: CapabilityTier;
  allowedPaths: string[];
  worktreePath: string;
  cliType: CliType;
  toolName: string;
  toolInput: ToolInput;
}

export interface Targets {
  isWrite: boolean;
  paths: string[];
  readPaths?: string[];
  unresolved?: boolean;
}

const writes = new Set([
  "write_file", "edit_file", "apply_patch", "write_to_file", "replace_file_content",
  "multi_replace_file_content", "write", "edit",
]);
const shells = new Set(["bash", "shell", "exec_command", "run_command", "shell_command"]);
const readGit = new Set(["status", "diff", "log", "show", "ls-files", "rev-parse"]);

function field(input: ToolInput, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.length) return value;
  }
}

function patchTargets(text: string): string[] {
  return [...text.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+)$/gm)]
    .map(match => match[1].trim());
}

// Skip sed addresses and substitution bodies before looking for a write command
// or flag. An empty target signals a write whose destination is unknown.
function sedWriteTargets(script: string): string[] {
  const targets: string[] = [];
  for (let command of script.split("\n")) {
    while (command) {
      command = command.replace(/^(?:[\s\d$~,+!{}]|\/(?:\\.|[^\\/])*\/[IM]*)*/, "");
      if (command.startsWith("s") && command.length > 1) {
        const delimiter = command[1];
        let remaining = 2;
        let i = 2;
        for (; i < command.length && remaining; i++) {
          if (command[i] === "\\") i++;
          else if (command[i] === delimiter) remaining--;
        }
        if (remaining && /[wW]/.test(command)) targets.push("");
        command = command.slice(i).replace(/^[\dgiImpPeM\s]*/, "");
      }
      // A semicolon inside s/pattern/replacement/ can itself be the delimiter.
      const end = command.indexOf(";");
      if (/^[wW]/.test(command)) targets.push(command.slice(1, end < 0 ? undefined : end).trim());
      if (end < 0) break;
      command = command.slice(end + 1);
    }
  }
  return targets;
}

// Parse literal arguments only. Dynamic shell expressions and unknown commands
// cannot establish a bounded write set.
function shellTargets(command: string): Targets {
  const result: Targets = { isWrite: false, paths: [] };
  const reads: string[] = [];
  const tokens = command.match(/\d*>&\d+|\d*<&-|\d*>&-|\d*>>?\|?|(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s\\'"|;&<>(){}])+|[|;&<(){}\n]/g) ?? [];
  let args: string[] = [];

  function read(paths: string[]) {
    for (const path of paths) reads.push(path);
  }

  function write(paths: string[]) {
    result.isWrite = true;
    if (!paths.length) result.unresolved = true;
    for (const path of paths) {
      if (!path || /[$\x60*?{}[\]]|^~/.test(path)) result.unresolved = true;
      else result.paths.push(path);
    }
  }

  function processCommand(words: string[]) {
    if (!words.length) return;
    const name = basename(words[0]);
    const rest = words.slice(1);
    const operands: string[] = [];
    const takesPattern = ["sed", "perl", "grep", "rg"].includes(name);
    const expressions: string[] = [];
    let patternFile = false;
    let inPlace = false;
    let literal = false;
    let targetDirectory = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (!literal && arg === "--") literal = true;
      else if (!literal && arg.startsWith("-")) {
        if (takesPattern) {
          const option = /^-([eEf])(.*)$/s.exec(arg) ?? /^--(regexp|file|expression)(?:=(.*))?$/s.exec(arg);
          if (option) {
            const value = arg.startsWith("--") ? option[2] ?? rest[++i] : option[2] || rest[++i];
            if (option[1] === "f" || option[1] === "file") {
              patternFile = true;
              if (value && name !== "perl") read([value]);
            } else expressions.push(value ?? "");
            continue;
          }
          if (/^-(?:[a-zA-Z]*i|-(?:in-place|inplace))/.test(arg)) inPlace = true;
        }
        if (name === "sed" && arg === "-i" && rest[i + 1] === "") i++;
        if (["-s", "--size"].includes(arg) && name === "truncate") i++;
        if (["-m", "--mode"].includes(arg) && name === "mkdir") i++;
        if (["-t", "--target-directory"].includes(arg) && ["mv", "cp", "ln"].includes(name)) {
          targetDirectory = true;
          write([rest[++i]]);
        }
        if (arg.startsWith("--target-directory=")) {
          targetDirectory = true;
          write([arg.slice("--target-directory=".length)]);
        }
      } else operands.push(arg);
    }
    switch (name) {
      case "tee": case "rm": case "mv": case "touch": case "mkdir": case "truncate":
        return write(operands);
      case "cp": case "ln":
        if (!targetDirectory) write(operands.length > 1 ? operands.slice(-1) : []);
        return read(targetDirectory ? operands : operands.slice(0, -1));
      case "chmod": case "chown":
        return write(operands.slice(1));
      case "sed": case "perl": {
        if (!expressions.length && !patternFile && operands.length) expressions.push(operands.shift()!);
        if (inPlace) return write(operands);
        if (name === "perl" || patternFile) write([]);
        if (name === "sed") {
          const targets = expressions.flatMap(sedWriteTargets);
          if (targets.length) write(targets);
        }
        return read(operands);
      }
      case "patch":
        return write(operands.slice(0, 1));
      case "git":
        // A patch file is an input. Its name cannot establish which files it edits.
        if (!readGit.has(rest[0])) write([]);
        if (rest.some(arg => arg === "--output" || arg.startsWith("--output="))) write([]);
        return read(operands.slice(1));
      case "ls": case "cat": case "head": case "tail": case "wc": case "stat":
        return read(operands);
      case "rg": case "grep":
        return read(expressions.length || patternFile ? operands : operands.slice(1));
      case "echo": case "printf": case "pwd":
        return;
      case "cd":
        if (tokens.length > words.length) write([]);
        return read(operands);
      default:
        write([]);
    }
  }

  function unquote(token: string) {
    return token.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g, (_, single, double, escaped) =>
      single ?? double?.replace(/\\(["\\$\x60])/g, "$1") ?? escaped);
  }

  if (/\$\(|\x60/.test(command)) write([]);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (/^(?:\d*>&\d+|\d*<&-|\d*>&-)$/.test(token)) continue;
    if (/^\d*>>?\|?$/.test(token)) {
      write(tokens[i + 1] ? [unquote(tokens[++i])] : []);
    } else if (token === "<") {
      if (tokens[i + 1]) read([unquote(tokens[++i])]);
    } else if (/^[|;&(){}\n]$/.test(token)) {
      processCommand(args);
      args = [];
    } else {
      args.push(unquote(token));
    }
  }
  processCommand(args);
  if (!result.isWrite) result.paths = reads;
  else if (reads.length) result.readPaths = reads;
  return result;
}

function rawTargets(cliType: CliType, toolName: string, input: ToolInput) {
  const name = toolName.toLowerCase();
  const cwd = field(input, "workdir", "cwd", "Cwd");
  let script = "";
  let targets: Targets;
  if (shells.has(name)) {
    const command = field(input, "command", "cmd", "CommandLine", "commandLine", "command_line");
    const argv = input.command;
    script = command ?? (Array.isArray(argv) && argv.every(arg => typeof arg === "string")
      ? (argv.length === 3 && /^-[a-z]*c$/.test(argv[1]) ? argv[2] : argv.join(" ")) : "");
    targets = script ? shellTargets(script) : { isWrite: true, paths: [], unresolved: true };
  } else {
    const path = field(input, "path", "Path", "file_path", "filePath", "TargetFile", "targetFile",
      "target_file", "AbsolutePath", "absolutePath", "DirectoryPath", "filename");
    const paths = cliType === "codex" && name === "apply_patch"
      ? patchTargets(field(input, "patch", "input", "diff") ?? "") : [];
    if (path) paths.push(path);
    targets = { isWrite: writes.has(name), paths };
  }
  // Keep '..' in both the working directory and the operand until symlinks are followed.
  if (cwd) {
    const fromCwd = (path: string) => isAbsolute(path) ? path : cwd + "/" + path;
    targets.paths = targets.paths.map(fromCwd);
    if (targets.readPaths) targets.readPaths = targets.readPaths.map(fromCwd);
  }
  return { targets, script };
}

function lexicalPath(root: string, path: string) {
  return relative(root, resolve(root, path)) || ".";
}

export function extractTargetPaths(cliType: CliType, toolName: string, input: ToolInput, worktreePath: string): Targets {
  const { targets } = rawTargets(cliType, toolName, input);
  const normalize = (paths: string[]) => [...new Set(paths.map(path => lexicalPath(worktreePath, path)))];
  targets.paths = normalize(targets.paths);
  if (targets.readPaths) targets.readPaths = normalize(targets.readPaths);
  return targets;
}

function outside(path: string) {
  return path === ".." || path.startsWith(".." + sep) || isAbsolute(path);
}

// The caller resolves the physical base once for all operands. A reversed
// stack lets a link's target run before the remaining path components.
function resolvePhysicalPosix(baseDir: string, inputPath: string): string {
  let current = isAbsolute(inputPath) ? "/" : baseDir;
  const pending = inputPath.split("/").reverse();
  let depth = 0;
  while (pending.length) {
    const segment = pending.pop()!;
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      current = dirname(current);
      continue;
    }
    const candidate = current === "/" ? "/" + segment : current + "/" + segment;
    if (lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (++depth > 40) throw new Error("Excessive symlink depth");
      const target = readlinkSync(candidate);
      if (isAbsolute(target)) current = "/";
      pending.push(...target.split("/").reverse());
    } else current = candidate;
  }
  return current;
}

function protectedPath(path: string) {
  return /^(?:\.codex|\.agents)(?:\/(?:hooks\.json|config\.toml|auth\.json))?$/i.test(path);
}

function allowedBy(patterns: string[]) {
  return patterns.length ? picomatch(patterns, { dot: true }) : () => true;
}

export function evaluatePreToolUse(input: GuardInput): WebhookDecision & { allowed: boolean } {
  const { role, tier, allowedPaths, worktreePath, cliType, toolName, toolInput } = input;
  const { targets, script } = rawTargets(cliType, toolName, toolInput);
  const { paths, readPaths = [], isWrite, unresolved } = targets;
  const block = (reason: string) => ({ action: "block" as const, allowed: false, reason });
  if (isWrite && (role === "SCOUT" || tier === "T3_SCOUT")) return block("Scouts cannot write");
  if (isWrite && allowedPaths.length && (!paths.length || unresolved)) {
    return block("Cannot determine all write targets");
  }
  if (unresolved && /(?:\.codex|\.agents)(?:[\/\\"']|$)/i.test(script)) return block("Protected hook path");
  if (unresolved && /(?:^|[\s"'=(,])\.\.(?:[\/\\"']|$)/.test(script)) return block("Path escapes worktree");
  const matches = allowedBy(allowedPaths);
  let root: string | undefined;
  const writePaths = new Set(isWrite ? paths : []);
  for (const raw of [...paths, ...readPaths]) {
    const path = lexicalPath(worktreePath, raw);
    if (outside(path)) return block("Path escapes worktree: " + path);
    let actual: string;
    try {
      root ??= lstatSync(worktreePath, { throwIfNoEntry: false })
        ? realpathSync(worktreePath) : resolvePhysicalPosix(process.cwd(), worktreePath);
      actual = relative(root, resolvePhysicalPosix(root, raw)) || ".";
    } catch {
      return block("Cannot resolve path: " + path);
    }
    if (outside(actual)) return block("Path escapes worktree: " + actual);
    if (!writePaths.has(raw)) continue;
    for (const candidate of [path, actual]) {
      if (protectedPath(candidate)) return block(`Protected hook path: ${candidate}`);
      if (!matches(candidate)) return block(`Outside allowedPaths: ${candidate}`);
    }
  }
  return { action: "allow", allowed: true };
}

export function verifyWorktreePaths(
  worktreePath: string, baseBranch: string, allowedPaths: string[], options?: GitOptions,
) {
  const paths = statusFiles(worktreePath, options).map(file => file.path);
  const committed = git(worktreePath, [
    "diff", "--name-only", "--no-renames", "-z", "--end-of-options", `${baseBranch}...HEAD`, "--",
  ], options);
  const checkedPaths = [...new Set([...paths, ...committed.split("\0").filter(Boolean)])];
  const matches = allowedBy(allowedPaths);
  const violations = checkedPaths.filter(path => protectedPath(path) || !matches(path));
  return { valid: violations.length === 0, violations, checkedPaths };
}

export class PathGuard {
  extractTargetPaths = extractTargetPaths;
  evaluatePreToolUse = evaluatePreToolUse;
  verifyWorktreePaths = verifyWorktreePaths;
}
