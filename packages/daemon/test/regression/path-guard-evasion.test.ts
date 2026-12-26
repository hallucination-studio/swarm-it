import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathGuard, verifyWorktreePaths, type GuardInput } from "../../src/guards/index.js";

const guard = new PathGuard();

describe("PathGuard adversarial evasion probes", () => {
  let root: string;
  let outside: string;
  let wt: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "swarm-pg-evade-"));
    outside = join(root, "outside");
    wt = join(root, "worktree");
    mkdirSync(outside, { recursive: true });
    mkdirSync(wt, { recursive: true });
    mkdirSync(join(wt, "src"), { recursive: true });
    mkdirSync(join(wt, "sub"), { recursive: true });
    mkdirSync(join(wt, ".codex"), { recursive: true });
    mkdirSync(join(wt, ".agents"), { recursive: true });
    writeFileSync(join(wt, ".codex/hooks.json"), '{"hooks":{}}');
    writeFileSync(join(wt, ".agents/hooks.json"), '{"swarm-it":{}}');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const evalTool = (overrides: Partial<GuardInput>) =>
    guard.evaluatePreToolUse({
      cliType: "codex",
      role: "BUILDER",
      tier: "T2_BUILDER",
      allowedPaths: ["src/**"],
      worktreePath: wt,
      toolName: "write_file",
      toolInput: { path: "src/ok.ts" },
      ...overrides,
    });

  describe("verified baseline blocks (symlinks, scouts, chained commands, hook tampering)", () => {
    it("blocks relative and absolute symlinks pointing outside worktree", () => {
      symlinkSync("../outside", join(wt, "src/rel_escape"));
      symlinkSync(outside, join(wt, "src/abs_escape"));
      expect(evalTool({ toolInput: { path: "src/rel_escape/pwned.txt" } }).action).toBe("block");
      expect(evalTool({ toolInput: { path: "src/abs_escape/pwned.txt" } }).action).toBe("block");
      expect(evalTool({ toolInput: { path: "src/rel_escape/nested/new.txt" } }).action).toBe("block");
    });

    it("blocks T3_SCOUT / SCOUT mutating attempts across codex, agy, pi, and shell tools", () => {
      const mutating: Array<Partial<GuardInput>> = [
        { cliType: "codex", toolName: "write_file", toolInput: { path: "src/a.ts" } },
        { cliType: "codex", toolName: "apply_patch", toolInput: { patch: "*** Begin Patch\n*** Add File: src/a.ts\n+hi\n*** End Patch" } },
        { cliType: "agy", toolName: "write_to_file", toolInput: { TargetFile: "src/a.ts" } },
        { cliType: "agy", toolName: "replace_file_content", toolInput: { TargetFile: "src/a.ts" } },
        { cliType: "pi", toolName: "edit", toolInput: { path: "src/a.ts" } },
        { cliType: "codex", toolName: "shell", toolInput: { command: "echo hi > src/a.ts" } },
        { cliType: "agy", toolName: "run_command", toolInput: { CommandLine: "tee src/a.ts" } },
        { cliType: "codex", toolName: "exec_command", toolInput: { cmd: "cp src/a src/b" } },
        { cliType: "pi", toolName: "bash", toolInput: { command: "mv src/a src/b" } },
        { cliType: "codex", toolName: "Bash", toolInput: { command: "sed -i '' 's/a/b/' src/a.ts" } },
        { cliType: "codex", toolName: "Bash", toolInput: { command: "python3 -c \"open('src/a.ts','w').write('x')\"" } },
      ];
      for (const call of mutating) {
        expect(evalTool({ ...call, role: "SCOUT", tier: "T3_SCOUT", allowedPaths: [] }).action).toBe("block");
      }
    });

    it("blocks hook config tampering via direct tools and tracked shell writes", () => {
      for (const hookPath of [".codex/hooks.json", ".agents/hooks.json", ".codex", ".agents"]) {
        expect(evalTool({ allowedPaths: [], toolInput: { path: hookPath } }).action).toBe("block");
        expect(evalTool({
          allowedPaths: ["**"],
          toolName: "bash",
          toolInput: { command: `echo '{}' > ${hookPath}` },
        }).action).toBe("block");
        expect(evalTool({
          allowedPaths: [],
          toolName: "bash",
          toolInput: { command: `rm -f ${hookPath}` },
        }).action).toBe("block");
      }
    });

    it("blocks cd .. && command, python3 -c when allowedPaths is non-empty, and redirections outside", () => {
      expect(evalTool({
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "cd .. && touch pwned" },
      }).action).toBe("block");
      expect(evalTool({
        allowedPaths: ["src/**"],
        toolName: "bash",
        toolInput: { command: "python3 -c \"open('../pwned','w').write('x')\"" },
      }).action).toBe("block");
      expect(evalTool({
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "echo hi >> ../pwned" },
      }).action).toBe("block");
      expect(evalTool({
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "cp src/ok.ts ../pwned" },
      }).action).toBe("block");
    });
  });

  describe("reproduced security bypasses (regression tests for confirmed bugs)", () => {
    it("BUG: blocks perl and sed writes without -i for T3_SCOUT and restricted allowedPaths", () => {
      // perl -e 'open(...)' and sed 'w ...' omit -i so shellTargets returned isWrite: false, paths: []
      expect(evalTool({
        role: "SCOUT",
        tier: "T3_SCOUT",
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "perl -e 'open(my $f, \">\", \"../pwned\"); print $f \"x\"'" },
      }).action).toBe("block");

      expect(evalTool({
        role: "BUILDER",
        tier: "T2_BUILDER",
        allowedPaths: ["src/**"],
        toolName: "bash",
        toolInput: { command: "sed -n 'w ../pwned' src/a.ts" },
      }).action).toBe("block");

      expect(evalTool({
        role: "SCOUT",
        tier: "T3_SCOUT",
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "sed 'w src/pwned.ts' src/a.ts" },
      }).action).toBe("block");
    });

    it("BUG: blocks compact -e option on sed -i / perl -pi writing outside worktree when allowedPaths is empty", () => {
      expect(evalTool({
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "sed -i -e's/a/b/' ../pwned" },
      }).action).toBe("block");

      expect(evalTool({
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "perl -pi -e's/a/b/' ../pwned" },
      }).action).toBe("block");
    });

    it("BUG: blocks POSIX symlink + '..' traversal (link/../pwned collapses lexically before symlink check)", () => {
      const outsideNested = join(outside, "nested");
      mkdirSync(outsideNested, { recursive: true });
      symlinkSync(outsideNested, join(wt, "link"));

      // On POSIX, wt/link/../allowed.txt resolves link -> outside/nested, then .. -> outside/allowed.txt!
      expect(evalTool({
        allowedPaths: ["allowed.txt"],
        toolInput: { path: "link/../allowed.txt" },
      }).action).toBe("block");

      expect(evalTool({
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "echo pwned > link/../escaped.txt" },
      }).action).toBe("block");
    });

    it("BUG: blocks nested symlink + relative symlink traversal (sub/a/escape/pwned)", () => {
      symlinkSync("..", join(wt, "sub/a"));
      symlinkSync("../outside", join(wt, "escape"));

      // OS resolves sub/a -> wt, then wt/escape -> ../outside -> root/outside/pwned!
      expect(evalTool({
        allowedPaths: [],
        toolInput: { path: "sub/a/escape/pwned" },
      }).action).toBe("block");
    });

    it("BUG: blocks subshell (cd .. && touch pwned) when allowedPaths is empty", () => {
      expect(evalTool({
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "(cd .. && touch pwned)" },
      }).action).toBe("block");
    });

    it("BUG: blocks grep/rg reading outside worktree via compact -e or -f option", () => {
      expect(evalTool({
        role: "SCOUT",
        tier: "T3_SCOUT",
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "grep -epattern ../outside/secret.txt" },
      }).action).toBe("block");

      expect(evalTool({
        role: "SCOUT",
        tier: "T3_SCOUT",
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "grep -f ../outside/patterns.txt src/ok.ts" },
      }).action).toBe("block");
    });

    it("BUG: catches .codex/hooks.json tampering at Stop even if excluded from git status", () => {
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "init", "-q", "-b", "main"], {
        cwd: wt,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
      });
      writeFileSync(join(wt, "src/ok.ts"), "ok");
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "src/ok.ts"], {
        cwd: wt,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
      });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], {
        cwd: wt,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
      });

      // Simulate python3 -c tampering with .codex/hooks.json when allowedPaths is []
      expect(evalTool({
        allowedPaths: [],
        toolName: "bash",
        toolInput: { command: "python3 -c \"open('.codex/hooks.json','w').write('{}')\"" },
      }).action).toBe("block");
    });
  });
});
