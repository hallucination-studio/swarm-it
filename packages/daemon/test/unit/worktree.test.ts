import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorktreeManager } from "../../src/worktree/index.js";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
const manager = new WorktreeManager({ env });
const git = (cwd: string, ...args: string[]) => execFileSync("git", [
  "-c", "user.name=test", "-c", "user.email=test@local", ...args,
], { cwd, env, encoding: "utf8" }).trim();

describe("WorktreeManager", () => {
  let repo: string;
  let worker: string;
  let branch: string;
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "swarm git-"));
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "base"), "start\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "initial");
    const created = manager.createWorktree(repo, "main", "team1", "member1");
    worker = created.worktreePath;
    branch = created.branchName;
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("checks out the team branch, excludes generated hooks and keeps adjacent files visible", () => {
    expect(worker).toBe(join(repo, ".swarm-it/worktrees/member1"));
    expect(branch).toBe("swarm/team1/member1");
    expect(git(worker, "branch", "--show-current")).toBe(branch);
    expect(git(repo, "status", "--porcelain")).toBe("");
    for (const dir of [".codex", ".agents"]) {
      mkdirSync(join(worker, dir));
      writeFileSync(join(worker, dir, "hooks.json"), "{}");
    }
    expect(git(worker, "status", "--porcelain")).toBe("");
    writeFileSync(join(worker, ".agents/notes"), "other");
    expect(git(worker, "status", "--porcelain", "-uall")).toBe("?? .agents/notes");
    expect(() => manager.createWorktree(repo, "main", "t", "../outside")).toThrow();
  });

  it("reports committed, modified, staged and untracked content without changing the index", () => {
    writeFileSync(join(worker, "committed"), "commit text\n");
    git(worker, "add", ".");
    git(worker, "commit", "-qm", "first");
    writeFileSync(join(worker, "base"), "dirty\n");
    writeFileSync(join(worker, "staged"), "stage\n");
    git(worker, "add", "staged");
    writeFileSync(join(worker, "new file"), "untracked\n");
    const before = git(worker, "status", "--porcelain");
    const diff = manager.getDiff(repo, worker, "main");
    expect(diff).toMatchObject({ memberId: "member1", branchName: branch, baseBranch: "main", aheadCommits: 1 });
    expect(diff.files.map(file => file.path).sort()).toEqual(["base", "committed", "new file", "staged"]);
    for (const text of ["commit text", "dirty", "stage", "untracked"]) expect(diff.unifiedDiff).toContain("+" + text);
    expect(git(worker, "status", "--porcelain")).toBe(before);
  });

  it("auto-commits worker changes, merges them and removes the worktree and branch", () => {
    writeFileSync(join(worker, "base"), "changed\n");
    writeFileSync(join(worker, "new"), "added\n");
    const result = manager.mergeWorktree(repo, worker, branch, "main", "Deliver feature");
    expect(result).toMatchObject({ merged: true, baseBranch: "main", commitSha: git(repo, "rev-parse", "HEAD") });
    expect(git(worker, "log", "-1", "--format=%s")).toBe("Deliver feature");
    expect(git(worker, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(repo, "base"), "utf8")).toBe("changed\n");
    expect(readFileSync(join(repo, "new"), "utf8")).toBe("added\n");
    manager.removeWorktree(repo, worker, branch);
    expect(existsSync(worker)).toBe(false);
    expect(git(repo, "branch", "--list", branch)).toBe("");
  });

  it("returns conflicts and restores the base branch and index", () => {
    writeFileSync(join(repo, "base"), "main change\n");
    git(repo, "commit", "-qam", "main");
    const head = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(worker, "base"), "worker change\n");
    const result = manager.mergeWorktree(repo, worker, branch, "main");
    expect(result).toMatchObject({ merged: false, baseBranch: "main", conflictFiles: ["base"], message: expect.any(String) });
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(existsSync(join(repo, ".git/MERGE_HEAD"))).toBe(false);
    expect(readFileSync(join(repo, "base"), "utf8")).toBe("main change\n");
    expect(readFileSync(join(worker, "base"), "utf8")).toBe("worker change\n");
  });

  it("preserves dirty base changes and keeps the branch on optional cleanup", () => {
    writeFileSync(join(repo, "base"), "local work\n");
    expect(() => manager.mergeWorktree(repo, worker, branch, "main")).toThrow(/clean/);
    expect(readFileSync(join(repo, "base"), "utf8")).toBe("local work\n");
    manager.removeWorktree(repo, worker);
    expect(git(repo, "branch", "--list", branch)).toBe(branch);
  });
});
