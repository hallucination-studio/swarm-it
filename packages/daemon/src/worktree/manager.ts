import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  MergeWorktreeResponseSchema, WorktreeDiffSchema,
  type MergeWorktreeResponse, type WorktreeDiff, type WorktreeFileChange,
} from "@swarm-it/protocol";

export interface GitOptions {
  env?: NodeJS.ProcessEnv;
}

export function git(cwd: string, args: string[], options?: GitOptions): string {
  const env = { ...process.env, ...options?.env };
  env.GIT_CONFIG_GLOBAL ??= "/dev/null";
  const result = spawnSync("git", [
    "-c", "user.name=swarm-it", "-c", "user.email=swarm-it@local", ...args,
  ], { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  // git diff --no-index reports differences with exit status 1.
  if (result.status !== 0 && !(result.status === 1 && args[1] === "--no-index")) {
    throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout;
}

export function statusFiles(cwd: string, options?: GitOptions): WorktreeFileChange[] {
  // Disable rename detection to check both endpoints, including deletions.
  return git(cwd, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"], options)
    .split("\0").filter(Boolean).map(entry => ({
      status: entry.slice(0, 2).trim(), path: entry.slice(3),
    }));
}

function excludeGeneratedFiles(repoPath: string, options: GitOptions) {
  const common = git(repoPath, ["rev-parse", "--git-common-dir"], options).trim();
  const file = resolve(repoPath, common, "info/exclude");
  mkdirSync(dirname(file), { recursive: true });
  const rules = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : [];
  const missing = [
    "/.swarm-it/worktrees/", "/.codex/hooks.json", "/.codex/config.toml", "/.codex/auth.json", "/.agents/hooks.json",
  ].filter(rule => !rules.includes(rule));
  if (missing.length) appendFileSync(file, "\n" + missing.join("\n") + "\n");
}

function validateId(id: string) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(id)) throw new Error(`Invalid worktree identifier: ${id}`);
}

export class WorktreeManager {
  constructor(private readonly options: GitOptions = {}) {}

  private run(cwd: string, ...args: string[]) {
    return git(cwd, args, this.options);
  }

  createWorktree(repoPath: string, baseBranch: string, teamId: string, memberId: string) {
    validateId(teamId);
    validateId(memberId);
    const worktreePath = resolve(repoPath, ".swarm-it", "worktrees", memberId);
    const branchName = `swarm/${teamId}/${memberId}`;
    this.run(repoPath, "check-ref-format", "--branch", baseBranch);
    excludeGeneratedFiles(repoPath, this.options);
    this.run(repoPath, "worktree", "add", "-b", branchName, "--", worktreePath, baseBranch);
    return { worktreePath, branchName };
  }

  getDiff(repoPath: string, worktreePath: string, baseBranch: string, memberId = basename(worktreePath)): WorktreeDiff {
    const branchName = this.run(worktreePath, "branch", "--show-current").trim();
    const head = this.run(worktreePath, "rev-parse", "HEAD").trim();
    const base = this.run(repoPath, "merge-base", "--", baseBranch, head).trim();
    const aheadCommits = Number(this.run(worktreePath, "rev-list", "--count", `${base}..HEAD`));
    const files = new Map<string, string>();
    const committed = this.run(worktreePath, "diff", "--name-status", "-z", "--no-renames", base, "HEAD", "--")
      .split("\0");
    for (let i = 0; i < committed.length - 1; i += 2) files.set(committed[i + 1], committed[i]);

    let unifiedDiff = this.run(worktreePath, "diff", "--no-ext-diff", "--no-renames", base, "--");
    for (const { path, status } of statusFiles(worktreePath, this.options)) {
      files.set(path, status);
      if (status === "??") {
        unifiedDiff += this.run(worktreePath, "diff", "--no-index", "--no-ext-diff", "--", "/dev/null", path);
      }
    }
    return WorktreeDiffSchema.parse({
      memberId, branchName, baseBranch, aheadCommits, unifiedDiff,
      files: Array.from(files, ([path, status]) => ({ path, status })),
    });
  }

  mergeWorktree(
    repoPath: string, worktreePath: string, branchName: string, baseBranch: string, commitMessage?: string,
  ): MergeWorktreeResponse {
    if (this.run(worktreePath, "branch", "--show-current").trim() !== branchName || !branchName) {
      throw new Error("Worker is not on the requested branch");
    }
    if (statusFiles(repoPath, this.options).length) throw new Error("Base worktree must be clean");
    if (this.run(repoPath, "branch", "--show-current").trim() !== baseBranch) {
      this.run(repoPath, "switch", "--", baseBranch);
    }
    if (statusFiles(worktreePath, this.options).length) {
      this.run(worktreePath, "add", "-A", "--", ".");
      if (this.run(worktreePath, "diff", "--cached", "--name-only", "-z")) {
        this.run(worktreePath, "commit", "-m", commitMessage ?? `Complete ${branchName}`);
      }
    }
    try {
      this.run(repoPath, "merge", "--no-ff", "-m", commitMessage ?? `Merge ${branchName}`, "--", branchName);
    } catch (error) {
      const mergeHead = this.run(repoPath, "rev-parse", "--git-path", "MERGE_HEAD").trim();
      if (!existsSync(resolve(repoPath, mergeHead))) throw error;
      let conflictFiles: string[];
      try {
        conflictFiles = this.run(repoPath, "diff", "--name-only", "--diff-filter=U", "-z")
          .split("\0").filter(Boolean);
      } finally {
        this.run(repoPath, "merge", "--abort");
      }
      if (!conflictFiles.length) throw error;
      return MergeWorktreeResponseSchema.parse({
        merged: false, baseBranch, conflictFiles, message: `Merge conflicts in ${conflictFiles.join(", ")}`,
      });
    }
    return MergeWorktreeResponseSchema.parse({
      merged: true, baseBranch, commitSha: this.run(repoPath, "rev-parse", "HEAD").trim(),
    });
  }

  removeWorktree(repoPath: string, worktreePath: string, branchName?: string): void {
    if (branchName && this.run(worktreePath, "branch", "--show-current").trim() !== branchName) {
      throw new Error("Refusing to delete an unrelated branch");
    }
    this.run(repoPath, "worktree", "remove", "--", worktreePath);
    if (branchName) this.run(repoPath, "branch", "-D", "--", branchName);
  }
}
