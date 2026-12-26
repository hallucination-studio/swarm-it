import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathGuard, verifyWorktreePaths, type GuardInput } from "../../src/guards/index.js";

const guard = new PathGuard();
const base: GuardInput = {
  cliType: "pi", toolName: "write", toolInput: { path: "src/a.ts" }, worktreePath: "/repo",
  role: "BUILDER", tier: "T2_BUILDER", allowedPaths: ["src/**"],
};
const check = (input: Partial<GuardInput>) => guard.evaluatePreToolUse({ ...base, ...input }).action;

describe("PathGuard", () => {
  it.each([
    ["codex", "write_file", "file_path"], ["codex", "edit_file", "path"],
    ["agy", "write_file", "Path"],
    ["agy", "write_to_file", "TargetFile"], ["agy", "replace_file_content", "TargetFile"],
    ["agy", "multi_replace_file_content", "TargetFile"], ["pi", "write", "path"], ["pi", "edit", "path"],
  ] as const)("checks %s %s against globs, role and tier", (cliType, toolName, key) => {
    const input = { cliType, toolName, toolInput: { [key]: "/repo/src/.hidden" } };
    expect(check(input)).toBe("allow");
    expect(check({ ...input, role: "SCOUT", allowedPaths: [] })).toBe("block");
    expect(check({ ...input, tier: "T3_SCOUT" })).toBe("block");
    expect(check({ ...input, toolInput: { [key]: "tests/a" } })).toBe("block");
  });

  it.each([
    ["codex", "read_file", "path"], ["agy", "read_file", "Path"],
    ["agy", "view_file", "AbsolutePath"], ["pi", "read", "path"],
  ] as const)("allows %s %s outside write globs but inside the worktree", (cliType, toolName, key) => {
    expect(check({ cliType, toolName, role: "SCOUT", toolInput: { [key]: "docs/path" } })).toBe("allow");
    expect(check({ cliType, toolName, toolInput: { [key]: "../escape" } })).toBe("block");
  });

  it("checks every added, updated, moved and deleted patch target", () => {
    const patch = [
      "*** Begin Patch", "*** Update File: src/a", "*** Move to: src/b", "*** Add File: src/c",
      "*** Delete File: other/d", "*** End Patch",
    ].join("\n");
    expect(guard.extractTargetPaths("codex", "apply_patch", { patch }, "/repo"))
      .toEqual({ isWrite: true, paths: ["src/a", "src/b", "src/c", "other/d"] });
    expect(check({ cliType: "codex", toolName: "apply_patch", toolInput: { patch } })).toBe("block");
  });

  it.each([
    "../bad", "src/../../bad", "/repo2/bad", ".codex/hooks.json", "/repo/.agents/hooks.json",
    ".codex/config.toml", ".codex/auth.json",
  ])("protects %s even without a glob restriction", path => {
    expect(check({ toolInput: { path }, allowedPaths: [] })).toBe("block");
  });

  it.each([
    ["codex", "Bash", "command"], ["codex", "shell", "command"], ["codex", "exec_command", "cmd"],
    ["agy", "run_command", "CommandLine"], ["pi", "bash", "command"],
  ] as const)("detects %s %s redirections and operators", (cliType, toolName, key) => {
    for (const cmd of ["echo hello >", "echo x>>", "cat a | tee -a", "rm -f", "mv src/old"]) {
      const input = { cliType, toolName, toolInput: { [key]: cmd + ' "src/a b"' } };
      expect(check(input)).toBe("allow");
      expect(check({ ...input, tier: "T3_SCOUT" })).toBe("block");
      expect(check({ ...input, toolInput: { [key]: cmd + " other" } })).toBe("block");
    }
  });

  it.each([
    "cp README src/out", "touch src/x", "mkdir -p src/x", "chmod 644 src/x", "chown me src/x",
    "ln -s a src/x", "truncate -s 0 src/x", "sed -i '' 's/a/b/' src/x", "perl -pi -e 's/a/b/' src/x",
    "patch src/x < changes.patch",
  ])("identifies the write in %s", command => {
    const input = { toolName: "bash", toolInput: { command } };
    expect(check({ ...input, role: "SCOUT" })).toBe("block");
    expect(check(input)).toBe("allow");
    expect(check({ ...input, toolInput: { command: command.replace("src/x", "bad").replace("src/out", "bad") } }))
      .toBe("block");
  });

  it.each(["ls", "cat f", "rg x", "grep -i x", "git status", "git diff", "pwd", "head a", "tail b", "echo '>'"])(
    "permits scout reads via %s", command => {
      expect(check({ role: "SCOUT", toolName: "bash", toolInput: { command } })).toBe("allow");
    });

  it.each([
    "git apply patch.diff", "patch < a.patch", "echo hi > $DEST", "rm", "mv ../outside src/x",
    "touch src/x && rm .agents/hooks.json", "echo x > .codex/hooks.json", "cat a | tee src/x bad",
    "python tool.py", "echo x >src/x; echo y >../bad", "cat ../bad", "cat /outside > src/x",
    "cp ../bad src/out", "cat < ../bad", "git diff --output=bad",
  ])("blocks unknown or forbidden targets for %s", command => {
    expect(check({ toolName: "bash", toolInput: { command } })).toBe("block");
  });

  it("checks the working directory of shell argv input", () => {
    const toolInput = { command: ["bash", "-lc", "touch x"], workdir: "src" };
    expect(check({ cliType: "codex", toolName: "shell", toolInput })).toBe("allow");
    expect(check({ cliType: "codex", toolName: "shell", toolInput: { ...toolInput, workdir: ".." } })).toBe("block");
  });
});

describe("worktree boundaries", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "swarm-guard-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("blocks new files under a symlink that escapes the worktree", () => {
    symlinkSync(tmpdir(), join(root, "src"));
    expect(check({ worktreePath: root })).toBe("block");
  });

  it("checks dangling links and fails closed on symlink loops", () => {
    mkdirSync(join(root, "src"));
    symlinkSync(join(tmpdir(), "missing", "out"), join(root, "src/a.ts"));
    symlinkSync("loop", join(root, "src/loop"));
    expect(check({ worktreePath: root })).toBe("block");
    expect(check({ worktreePath: root, toolInput: { path: "src/loop" } })).toBe("block");
  });

  it("checks committed, staged, dirty, moved and untracked files including dotfiles", () => {
    const git = (...args: string[]) => execFileSync("git", [
      "-c", "user.name=test", "-c", "user.email=test@local", ...args,
    ], { cwd: root, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    git("init", "-q", "-b", "main");
    writeFileSync(join(root, "old"), "old");
    git("add", ".");
    git("commit", "-qm", "base");
    git("switch", "-qc", "worker");
    mkdirSync(join(root, "src"));
    git("mv", "old", "src/new");
    git("commit", "-qm", "move");
    writeFileSync(join(root, "src/new"), "dirty");
    writeFileSync(join(root, "src/.hidden"), "dot");
    writeFileSync(join(root, "staged"), "new");
    git("add", "staged");
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs/a b"), "unknown");
    const result = verifyWorktreePaths(root, "main", ["src/**"]);
    expect(result.valid).toBe(false);
    expect(result.checkedPaths.sort()).toEqual(["docs/a b", "old", "src/.hidden", "src/new", "staged"]);
    expect(result.violations.sort()).toEqual(["docs/a b", "old", "staged"]);
    expect(verifyWorktreePaths(root, "main", ["**"]).valid).toBe(true);
  });
});
