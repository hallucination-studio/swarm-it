import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  WorktreeManager,
  findOutOfScopePaths,
  isPathWithinContractScope,
} from "../../src/worktree/index.js";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
const manager = new WorktreeManager({ env });
const git = (cwd: string, ...args: string[]) => execFileSync("git", [
  "-c", "user.name=test", "-c", "user.email=test@local", ...args,
], { cwd, env, encoding: "utf8" }).trim();

describe("WorktreeManager & Contract Scope Guards", () => {
  let repo: string;
  let worker: string;
  let branch: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "swarm-git-"));
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "base"), "start\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "initial");
    const created = manager.createWorktree(repo, "main", "run1", "member1");
    worker = created.worktreePath;
    branch = created.branchName;
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("checks out worktrees, excludes generated hook configs, and validates scope rules", () => {
    expect(worker).toBe(join(repo, ".swarm-it/worktrees/member1"));
    expect(branch).toBe("swarm/run1/member1");
    for (const dir of [".codex", ".agents"]) {
      mkdirSync(join(worker, dir));
      writeFileSync(join(worker, dir, "hooks.json"), "{}");
    }
    expect(git(worker, "status", "--porcelain")).toBe("");

    expect(isPathWithinContractScope("src/auth/token.ts", ["src/auth/**"], [])).toBe(true);
    expect(isPathWithinContractScope("src/db/pool.ts", ["src/auth/**"], [])).toBe(false);
    expect(isPathWithinContractScope("../outside.ts", ["**"], [])).toBe(false);
    expect(
      findOutOfScopePaths(["src/auth/a.ts", "src/db/b.ts", ".codex/hooks.json"], ["src/auth/**"], []),
    ).toEqual(["src/db/b.ts"]);
  });

  it("commits worktree changes cleanly, merges hierarchical branches, and detects conflicts", () => {
    const intWt = manager.createWorktree(repo, "main", "run1", "and-root");
    const sliceA = manager.createWorktree(repo, intWt.branchName, "run1", "slice-a");
    const sliceB = manager.createWorktree(repo, intWt.branchName, "run1", "slice-b");

    writeFileSync(join(sliceA.worktreePath, "a.ts"), "export const a = 1;\n");
    const commitA = manager.commitWorktreeChanges(repo, sliceA.worktreePath, intWt.branchName, "add a");
    expect(commitA.committed).toBe(true);
    expect(commitA.changedFiles).toEqual(["a.ts"]);

    writeFileSync(join(sliceB.worktreePath, "b.ts"), "export const b = 2;\n");
    const commitB = manager.commitWorktreeChanges(repo, sliceB.worktreePath, intWt.branchName, "add b");
    expect(commitB.committed).toBe(true);

    expect(manager.mergeBranch(intWt.worktreePath, sliceA.branchName, "merge a").ok).toBe(true);
    expect(manager.mergeBranch(intWt.worktreePath, sliceB.branchName, "merge b").ok).toBe(true);
    expect(readFileSync(join(intWt.worktreePath, "a.ts"), "utf8")).toContain("a = 1");
    expect(readFileSync(join(intWt.worktreePath, "b.ts"), "utf8")).toContain("b = 2");

    // Apply verified integration branch back to clean main workspace
    const applied = manager.applyBranchToWorkspace(repo, intWt.branchName, "main");
    expect(applied.applied).toBe(true);
    expect(existsSync(join(repo, "a.ts"))).toBe(true);
    expect(existsSync(join(repo, "b.ts"))).toBe(true);

    // Conflicting sibling branches abort cleanly and report conflicted files
    const c1 = manager.createWorktree(repo, "main", "run1", "conf-1");
    const c2 = manager.createWorktree(repo, "main", "run1", "conf-2");
    writeFileSync(join(c1.worktreePath, "base"), "version-1\n");
    manager.commitWorktreeChanges(repo, c1.worktreePath, "main", "v1");
    writeFileSync(join(c2.worktreePath, "base"), "version-2\n");
    manager.commitWorktreeChanges(repo, c2.worktreePath, "main", "v2");

    const conflict = manager.mergeBranch(c1.worktreePath, c2.branchName, "merge conflict");
    expect(conflict.ok).toBe(false);
    expect(conflict.conflictFiles).toContain("base");
    expect(git(c1.worktreePath, "status", "--porcelain")).toBe("");
  }, 15_000);

  it("removes a worktree cleanly", () => {
    manager.removeWorktree(repo, worker, branch);
    expect(existsSync(worker)).toBe(false);
    expect(git(repo, "branch", "--list", branch)).toBe("");
  });

  it("snapshots dirty working trees without touching git index and patches verified diffs back cleanly", () => {
    // Modify tracked file and create untracked file in dirty working tree
    writeFileSync(join(repo, "base"), "dirty-uncommitted\n");
    writeFileSync(join(repo, "local-draft.ts"), "export const draft = true;\n");
    const statusBefore = git(repo, "status", "--porcelain", "-uall");

    const snapRef = manager.snapshotWorkspaceIfDirty(repo, "main", "run-dirty-1");
    expect(snapRef).toBe("swarm-base/run-dirty-1");
    // Index and working tree of repo must remain completely untouched!
    expect(git(repo, "status", "--porcelain", "-uall")).toBe(statusBefore);

    // Worktree forked from snapshot sees dirty edits
    const pulseWt = manager.createWorktree(repo, snapRef, "run-dirty-1", "pulse1");
    expect(readFileSync(join(pulseWt.worktreePath, "base"), "utf8")).toBe("dirty-uncommitted\n");
    expect(readFileSync(join(pulseWt.worktreePath, "local-draft.ts"), "utf8")).toContain("draft = true");

    // Pulse makes verified edits on top of snapshot
    writeFileSync(join(pulseWt.worktreePath, "local-draft.ts"), "export const draft = false;\nexport const fixed = 42;\n");
    writeFileSync(join(pulseWt.worktreePath, "new-feature.ts"), "export const feat = 'ok';\n");
    manager.commitWorktreeChanges(repo, pulseWt.worktreePath, snapRef, "verified fix");

    // Branch diff relative to snapshot shows ONLY pulse changes (not pre-existing dirty 'base')
    const diff = manager.getBranchDiff(repo, pulseWt.branchName, snapRef, "run-dirty-1");
    expect(diff.files.map(f => f.path).sort()).toEqual(["local-draft.ts", "new-feature.ts"]);

    // Apply verified diff back onto dirty workspace without losing 'base'
    const applied = manager.applyBranchToWorkspace(repo, pulseWt.branchName, "main", snapRef);
    expect(applied.applied).toBe(true);
    expect(readFileSync(join(repo, "base"), "utf8")).toBe("dirty-uncommitted\n");
    expect(readFileSync(join(repo, "local-draft.ts"), "utf8")).toContain("fixed = 42");
    expect(readFileSync(join(repo, "new-feature.ts"), "utf8")).toContain("feat = 'ok'");
  });
});
