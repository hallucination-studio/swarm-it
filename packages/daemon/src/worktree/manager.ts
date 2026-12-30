import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import picomatch from "picomatch";
import {
  WorktreeDiffSchema,
  type WorktreeDiff,
  type WorktreeFileChange,
} from "@swarm-it/protocol";

export interface GitOptions {
  env?: NodeJS.ProcessEnv;
}

const GENERATED_PATH_PREFIXES = [
  ".swarm-it/",
  ".codex/hooks.json",
  ".codex/config.toml",
  ".agents/hooks.json",
  ".dsh/hooks.json",
];

function isGeneratedHarnessFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\/+/, "");
  return GENERATED_PATH_PREFIXES.some(prefix =>
    prefix.endsWith("/") ? norm === prefix.slice(0, -1) || norm.startsWith(prefix) : norm === prefix,
  );
}

export function normalizeRelativePath(targetPath: string, worktreeRoot?: string): string | null {
  const raw = targetPath.trim();
  if (!raw) return null;
  if (worktreeRoot) {
    const absRoot = resolve(worktreeRoot);
    const absTarget = resolve(absRoot, raw);
    const rel = relative(absRoot, absTarget);
    if (rel.startsWith("..") || rel.includes(`..${sep}`)) {
      return `../${basename(absTarget)}`;
    }
    return rel.replace(/\\/g, "/").replace(/^\.\/+/, "");
  }
  return raw.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function expandScopePattern(pattern: string): string[] {
  const clean = pattern.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!clean || clean === "*" || clean === "**" || clean === "**/*") return ["**"];
  if (/[*?[\]{}!]/.test(clean)) return [clean];
  return [clean, `${clean}/**`];
}

export function isPathWithinContractScope(
  relPath: string,
  allowedPaths: readonly string[] = [],
  forbiddenPaths: readonly string[] = [],
): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!norm) return true;
  if (norm.startsWith("../") || norm === "..") return false;
  if (isGeneratedHarnessFile(norm)) return true;

  if (forbiddenPaths.length > 0) {
    const forbiddenMatchers = forbiddenPaths.flatMap(expandScopePattern).map(p => picomatch(p, { dot: true }));
    if (forbiddenMatchers.some(match => match(norm))) return false;
  }

  if (allowedPaths.length === 0) return true;
  const allowedMatchers = allowedPaths.flatMap(expandScopePattern).map(p => picomatch(p, { dot: true }));
  return allowedMatchers.some(match => match(norm));
}

export function findOutOfScopePaths(
  changedFiles: readonly string[],
  allowedPaths: readonly string[] = [],
  forbiddenPaths: readonly string[] = [],
): string[] {
  return changedFiles.filter(file => !isPathWithinContractScope(file, allowedPaths, forbiddenPaths));
}

export function git(cwd: string, args: string[], options?: GitOptions): string {
  const env = { ...process.env, ...options?.env };
  env.GIT_CONFIG_GLOBAL ??= "/dev/null";
  const result = spawnSync("git", [
    "-c", "user.name=swarm-it", "-c", "user.email=swarm-it@local", ...args,
  ], { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0 && !(result.status === 1 && args[1] === "--no-index")) {
    throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout;
}

export function statusFiles(cwd: string, options?: GitOptions): WorktreeFileChange[] {
  return git(cwd, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"], options)
    .split("\0")
    .filter(Boolean)
    .map(entry => ({
      status: entry.slice(0, 2).trim(),
      path: entry.slice(3),
    }))
    .filter(entry => !isGeneratedHarnessFile(entry.path));
}

const reposWithGeneratedExcludes = new Set<string>();

function excludeGeneratedFiles(repoPath: string, options: GitOptions) {
  const key = resolve(repoPath);
  if (reposWithGeneratedExcludes.has(key)) return;
  const common = git(repoPath, ["rev-parse", "--git-common-dir"], options).trim();
  const file = resolve(repoPath, common, "info/exclude");
  mkdirSync(dirname(file), { recursive: true });
  const rules = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : [];
  const missing = [
    "/.swarm-it/worktrees/",
    "/.codex/hooks.json",
    "/.codex/config.toml",
    "/.agents/hooks.json",
  ].filter(rule => !rules.includes(rule));
  if (missing.length) appendFileSync(file, "\n" + missing.join("\n") + "\n");
  reposWithGeneratedExcludes.add(key);
}

function validateId(id: string) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(id)) throw new Error(`Invalid worktree identifier: ${id}`);
}

export class WorktreeManager {
  constructor(private readonly options: GitOptions = {}) {}

  private run(cwd: string, ...args: string[]) {
    return git(cwd, args, this.options);
  }

  isGitRepository(repoPath: string): boolean {
    try {
      return this.run(repoPath, "rev-parse", "--is-inside-work-tree").trim() === "true";
    } catch {
      return false;
    }
  }

  ensureRepoBaseline(repoPath: string, baseBranch = "main"): boolean {
    mkdirSync(repoPath, { recursive: true });
    if (!existsSync(join(repoPath, ".git")) && !this.isGitRepository(repoPath)) {
      try {
        this.run(repoPath, "init", "-q", "-b", baseBranch);
      } catch {
        return false;
      }
    }
    try {
      this.run(repoPath, "rev-parse", "--verify", "HEAD");
      return true;
    } catch {
      try {
        this.run(repoPath, "commit", "--allow-empty", "-m", "swarm-it: initial baseline");
        return true;
      } catch {
        return false;
      }
    }
  }

  createWorktree(repoPath: string, baseRef: string, teamId: string, memberId: string) {
    validateId(teamId);
    validateId(memberId);
    const worktreePath = resolve(repoPath, ".swarm-it", "worktrees", memberId);
    const branchName = `swarm/${teamId}/${memberId}`;
    this.run(repoPath, "check-ref-format", "--branch", baseRef);
    excludeGeneratedFiles(repoPath, this.options);
    this.run(repoPath, "worktree", "add", "-b", branchName, "--", worktreePath, baseRef);
    return { worktreePath, branchName };
  }

  /**
   * Captures a dirty working tree into a synthetic git branch (`swarm-base/<runSlug>`)
   * using a temporary GIT_INDEX_FILE without mutating the user's index, HEAD, or files.
   * Returns `baseBranch` unchanged when the working tree is clean.
   */
  snapshotWorkspaceIfDirty(repoPath: string, baseBranch: string, runId: string): string {
    if (!existsSync(repoPath) || !this.isGitRepository(repoPath)) {
      return baseBranch;
    }
    const dirty = statusFiles(repoPath, this.options);
    if (dirty.length === 0) {
      return baseBranch;
    }

    const tmpIndex = join(tmpdir(), `swarm-it-idx-${randomUUID()}`);
    try {
      const headSha = this.run(repoPath, "rev-parse", baseBranch).trim();
      const idxEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...this.options.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_INDEX_FILE: tmpIndex,
      };
      git(repoPath, ["read-tree", headSha], { env: idxEnv });
      git(repoPath, ["add", "-A", "--", "."], { env: idxEnv });
      for (const excluded of [
        ".codex/hooks.json",
        ".codex/config.toml",
        ".agents/hooks.json",
        ".dsh/hooks.json",
        ".swarm-it",
      ]) {
        spawnSync("git", ["rm", "-rf", "--cached", "--ignore-unmatch", "--", excluded], {
          cwd: repoPath,
          env: idxEnv,
        });
      }
      const treeSha = git(repoPath, ["write-tree"], { env: idxEnv }).trim();
      const commitSha = git(
        repoPath,
        ["commit-tree", treeSha, "-p", headSha, "-m", `swarm-it: workspace snapshot (${runId})`],
        { env: idxEnv },
      ).trim();
      const runSlug = runId.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+/, "").slice(0, 24) || "run";
      const snapshotBranch = `swarm-base/${runSlug}`;
      this.run(repoPath, "branch", "-f", snapshotBranch, commitSha);
      return snapshotBranch;
    } finally {
      rmSync(tmpIndex, { force: true });
    }
  }

  listChangedFiles(repoPath: string, worktreePath: string, baseRef: string): string[] {
    const head = this.run(worktreePath, "rev-parse", "HEAD").trim();
    const base = this.run(repoPath, "merge-base", "--", baseRef, head).trim();
    const files = new Set<string>();
    const committed = this.run(worktreePath, "diff", "--name-only", "-z", "--no-renames", base, "HEAD", "--")
      .split("\0")
      .filter(Boolean);
    for (const f of committed) {
      if (!isGeneratedHarnessFile(f)) files.add(f);
    }
    const working = this.run(worktreePath, "diff", "--name-only", "-z", "--no-renames", base, "--")
      .split("\0")
      .filter(Boolean);
    for (const f of working) {
      if (!isGeneratedHarnessFile(f)) files.add(f);
    }
    for (const { path } of statusFiles(worktreePath, this.options)) {
      if (!isGeneratedHarnessFile(path)) files.add(path);
    }
    return [...files].sort();
  }

  commitWorktreeChanges(
    repoPath: string,
    worktreePath: string,
    baseRef: string,
    message: string,
  ): { committed: boolean; commitSha: string; changedFiles: string[]; diffSummary: string } {
    const dirty = statusFiles(worktreePath, this.options);
    let committed = false;
    if (dirty.length > 0) {
      this.run(worktreePath, "add", "-A", "--", ".");
      for (const excluded of [".codex/hooks.json", ".codex/config.toml", ".agents/hooks.json", ".swarm-it"]) {
        spawnSync("git", ["reset", "-q", "HEAD", "--", excluded], {
          cwd: worktreePath,
          env: { ...process.env, ...this.options.env, GIT_CONFIG_GLOBAL: "/dev/null" },
        });
      }
      const staged = this.run(worktreePath, "diff", "--cached", "--name-only").trim();
      if (staged) {
        this.run(worktreePath, "commit", "-m", message);
        committed = true;
      }
    }
    const commitSha = this.run(worktreePath, "rev-parse", "HEAD").trim();
    const changedFiles = this.listChangedFiles(repoPath, worktreePath, baseRef);
    const base = this.run(repoPath, "merge-base", "--", baseRef, commitSha).trim();
    const shortStat = this.run(worktreePath, "diff", "--shortstat", base, commitSha, "--").trim();
    const diffSummary = shortStat || (changedFiles.length > 0 ? `${changedFiles.length} file(s) changed` : "No file changes");
    return { committed, commitSha, changedFiles, diffSummary };
  }

  revertOutOfScopeChanges(
    repoPath: string,
    worktreePath: string,
    baseRef: string,
    allowedPaths: readonly string[] = [],
    forbiddenPaths: readonly string[] = [],
  ): string[] {
    if (allowedPaths.length === 0 && forbiddenPaths.length === 0) return [];
    const changed = this.listChangedFiles(repoPath, worktreePath, baseRef);
    const outOfScope = findOutOfScopePaths(changed, allowedPaths, forbiddenPaths);
    if (outOfScope.length === 0) return [];

    const env = { ...process.env, ...this.options.env, GIT_CONFIG_GLOBAL: "/dev/null" };
    for (const rel of outOfScope) {
      const checkInBase = spawnSync("git", ["cat-file", "-e", `${baseRef}:${rel}`], {
        cwd: worktreePath,
        env,
      });
      if (checkInBase.status === 0) {
        spawnSync("git", ["checkout", baseRef, "--", rel], { cwd: worktreePath, env });
      } else {
        spawnSync("git", ["rm", "-rf", "--quiet", "--ignore-unmatch", "--", rel], {
          cwd: worktreePath,
          env,
        });
        rmSync(resolve(worktreePath, rel), { recursive: true, force: true });
      }
    }
    return outOfScope;
  }

  mergeBranch(
    targetWorktreePath: string,
    sourceBranch: string,
    message: string,
  ): { ok: boolean; commitSha: string | null; conflictFiles: string[]; output: string } {
    const env = { ...process.env, ...this.options.env, GIT_CONFIG_GLOBAL: "/dev/null" };
    const result = spawnSync(
      "git",
      ["-c", "user.name=swarm-it", "-c", "user.email=swarm-it@local", "merge", "--no-ff", "--no-edit", "-m", message, sourceBranch],
      { cwd: targetWorktreePath, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    );
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
    if (result.status === 0) {
      const commitSha = this.run(targetWorktreePath, "rev-parse", "HEAD").trim();
      return { ok: true, commitSha, conflictFiles: [], output };
    }
    const conflictOut = spawnSync(
      "git",
      ["diff", "--name-only", "--diff-filter=U"],
      { cwd: targetWorktreePath, env, encoding: "utf8" },
    ).stdout ?? "";
    const conflictFiles = conflictOut.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    spawnSync("git", ["merge", "--abort"], { cwd: targetWorktreePath, env });
    return { ok: false, commitSha: null, conflictFiles, output };
  }

  applyBranchToWorkspace(
    repoPath: string,
    sourceBranch: string,
    baseBranch: string,
    snapshotBaseRef?: string | null,
  ): { applied: boolean; branchName: string; baseBranch: string; message: string } {
    const dirty = statusFiles(repoPath, this.options);
    const isSnapshotBase = Boolean(snapshotBaseRef && snapshotBaseRef !== baseBranch);

    if (isSnapshotBase || (dirty.length > 0 && snapshotBaseRef)) {
      const diffBase = snapshotBaseRef ?? baseBranch;
      const patch = this.run(repoPath, "diff", "--binary", "--no-ext-diff", diffBase, sourceBranch, "--");
      if (!patch.trim()) {
        return {
          applied: true,
          branchName: sourceBranch,
          baseBranch,
          message: `Verified branch ${sourceBranch} has no additional file changes relative to workspace snapshot.`,
        };
      }
      const env = { ...process.env, ...this.options.env, GIT_CONFIG_GLOBAL: "/dev/null" };
      const directCheck = spawnSync("git", ["apply", "--check", "--whitespace=nowarn", "-"], {
        cwd: repoPath,
        env,
        input: patch,
        encoding: "utf8",
      });
      if (directCheck.status === 0) {
        const applied = spawnSync("git", ["apply", "--whitespace=nowarn", "-"], {
          cwd: repoPath,
          env,
          input: patch,
          encoding: "utf8",
        });
        if (applied.status === 0) {
          return {
            applied: true,
            branchName: sourceBranch,
            baseBranch,
            message: `Applied verified diff (${diffBase}..${sourceBranch}) cleanly onto workspace working tree.`,
          };
        }
      }
      const threeWayCheck = spawnSync("git", ["apply", "--check", "--3way", "--whitespace=nowarn", "-"], {
        cwd: repoPath,
        env,
        input: patch,
        encoding: "utf8",
      });
      if (threeWayCheck.status === 0) {
        const applied3 = spawnSync("git", ["apply", "--3way", "--whitespace=nowarn", "-"], {
          cwd: repoPath,
          env,
          input: patch,
          encoding: "utf8",
        });
        if (applied3.status === 0) {
          return {
            applied: true,
            branchName: sourceBranch,
            baseBranch,
            message: `Applied verified diff (${diffBase}..${sourceBranch}) via 3-way patch onto workspace.`,
          };
        }
      }
      const errOut = (threeWayCheck.stderr || directCheck.stderr || "patch conflict").trim();
      return {
        applied: false,
        branchName: sourceBranch,
        baseBranch,
        message: `Conflict applying ${sourceBranch} onto dirty workspace: ${errOut}`,
      };
    }

    if (dirty.length > 0) {
      return {
        applied: false,
        branchName: sourceBranch,
        baseBranch,
        message: `Workspace has ${dirty.length} uncommitted file(s). Commit or stash local changes first, or merge ${sourceBranch} manually.`,
      };
    }
    const currentBranch = this.run(repoPath, "branch", "--show-current").trim();
    if (currentBranch && currentBranch !== baseBranch) {
      return {
        applied: false,
        branchName: sourceBranch,
        baseBranch,
        message: `Workspace is currently on "${currentBranch}" instead of "${baseBranch}". Merge ${sourceBranch} manually.`,
      };
    }
    const merged = this.mergeBranch(repoPath, sourceBranch, `swarm-it: apply verified frontier branch ${sourceBranch}`);
    if (!merged.ok) {
      return {
        applied: false,
        branchName: sourceBranch,
        baseBranch,
        message: `Merge conflict applying ${sourceBranch}: ${merged.conflictFiles.join(", ") || merged.output}`,
      };
    }
    return {
      applied: true,
      branchName: sourceBranch,
      baseBranch,
      message: `Merged verified branch ${sourceBranch} into ${baseBranch} (${merged.commitSha?.slice(0, 7) ?? "HEAD"}).`,
    };
  }

  getBranchDiff(repoPath: string, branchName: string, baseBranch: string, labelId = branchName): WorktreeDiff {
    const head = this.run(repoPath, "rev-parse", branchName).trim();
    const base = this.run(repoPath, "merge-base", "--", baseBranch, head).trim();
    const aheadCommits = Number(this.run(repoPath, "rev-list", "--count", `${base}..${head}`));
    const files = new Map<string, string>();
    const committed = this.run(repoPath, "diff", "--name-status", "-z", "--no-renames", base, head, "--").split("\0");
    for (let i = 0; i < committed.length - 1; i += 2) {
      const p = committed[i + 1]!;
      if (!isGeneratedHarnessFile(p)) files.set(p, committed[i]!);
    }
    const unifiedDiff = this.run(repoPath, "diff", "--no-ext-diff", "--no-renames", base, head, "--");
    return WorktreeDiffSchema.parse({
      memberId: labelId,
      branchName,
      baseBranch,
      aheadCommits,
      unifiedDiff,
      files: Array.from(files, ([path, status]) => ({ path, status })),
    });
  }

  getDiff(repoPath: string, worktreePath: string, baseBranch: string, memberId = basename(worktreePath)): WorktreeDiff {
    const branchName = this.run(worktreePath, "branch", "--show-current").trim();
    const head = this.run(worktreePath, "rev-parse", "HEAD").trim();
    const base = this.run(repoPath, "merge-base", "--", baseBranch, head).trim();
    const aheadCommits = Number(this.run(worktreePath, "rev-list", "--count", `${base}..HEAD`));
    const files = new Map<string, string>();
    const committed = this.run(worktreePath, "diff", "--name-status", "-z", "--no-renames", base, "HEAD", "--")
      .split("\0");
    for (let i = 0; i < committed.length - 1; i += 2) {
      const p = committed[i + 1]!;
      if (!isGeneratedHarnessFile(p)) files.set(p, committed[i]!);
    }

    let unifiedDiff = this.run(worktreePath, "diff", "--no-ext-diff", "--no-renames", base, "--");
    for (const { path, status } of statusFiles(worktreePath, this.options)) {
      files.set(path, status);
      if (status === "??") {
        unifiedDiff += this.run(worktreePath, "diff", "--no-index", "--no-ext-diff", "--", "/dev/null", path);
      }
    }
    return WorktreeDiffSchema.parse({
      memberId,
      branchName,
      baseBranch,
      aheadCommits,
      unifiedDiff,
      files: Array.from(files, ([path, status]) => ({ path, status })),
    });
  }

  removeWorktree(repoPath: string, worktreePath: string, branchName?: string): void {
    if (existsSync(worktreePath)) {
      if (branchName && this.run(worktreePath, "branch", "--show-current").trim() !== branchName) {
        throw new Error("Refusing to delete an unrelated branch");
      }
      this.run(repoPath, "worktree", "remove", "--force", "--", worktreePath);
    }
    if (branchName) {
      spawnSync("git", ["branch", "-D", "--", branchName], {
        cwd: repoPath,
        env: { ...process.env, ...this.options.env, GIT_CONFIG_GLOBAL: "/dev/null" },
      });
    }
  }
}
