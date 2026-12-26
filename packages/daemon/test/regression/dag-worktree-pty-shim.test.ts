import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { formatCliOutput, runHookCli } from "@swarm-it/shim";
import { AdapterRegistry, DagScheduler, OutputRingBuffer, PtySupervisor, SwarmDatabase, WorktreeManager, detectCycle } from "../../src/index.js";
import { fixture } from "../integration/fixture.js";

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    env: gitEnv,
    encoding: "utf8",
  }).trim();

describe("DAG, Mailbox, Worktree, PTY, and Shim boundary probes", () => {
  it("handles complex multi-node diamond DAGs, cycle rejection, and large graphs", () => {
    // Multi-level diamond: root -> (b, c) -> d -> (e, f) -> sink
    expect(detectCycle([
      { id: "root", dependsOn: [] },
      { id: "b", dependsOn: ["root"] },
      { id: "c", dependsOn: ["root"] },
      { id: "d", dependsOn: ["b", "c"] },
      { id: "e", dependsOn: ["d"] },
      { id: "f", dependsOn: ["d"] },
      { id: "sink", dependsOn: ["e", "f"] },
    ])).toBe(false);

    // 4-node cycle hidden in larger DAG
    expect(detectCycle([
      { id: "root", dependsOn: [] },
      { id: "a", dependsOn: ["root", "d"] },
      { id: "b", dependsOn: ["a"] },
      { id: "c", dependsOn: ["b"] },
      { id: "d", dependsOn: ["c"] },
    ])).toBe(true);

    // Stress: 500-node layered DAG
    const large = Array.from({ length: 500 }, (_, i) => ({
      id: `t${i}`,
      dependsOn: i > 0 ? [`t${i - 1}`, ...(i > 5 ? [`t${i - 5}`] : [])] : [],
    }));
    expect(detectCycle(large)).toBe(false);
    large[0].dependsOn.push("t499");
    expect(detectCycle(large)).toBe(true);
  });

  it("enforces hopCount <= 4 at both REST and SQLite DB levels", async () => {
    const { api, daemon, setup } = fixture();
    const { member, prefix } = await setup("codex");

    await api("POST", `${prefix}/mailbox`, { toMemberId: member.id, content: "ok", hopCount: 4 }, 201);
    await api("POST", `${prefix}/mailbox`, { toMemberId: member.id, content: "bad", hopCount: 5 }, 400);

    // Direct DB CHECK constraint
    expect(() =>
      daemon.db.db.prepare(
        "INSERT INTO mailbox_messages (id, team_id, to_member_id, content, hop_count, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("m1", member.teamId, member.id, "direct", 5, "now"),
    ).toThrow(/CHECK constraint/i);
  });

  it("handles mergeWorktree with untracked files and conflicts without corrupting baseBranch", () => {
    const repo = mkdtempSync(join(tmpdir(), "swarm-wt-reg-"));
    try {
      git(repo, "init", "-q", "-b", "main");
      writeFileSync(join(repo, "shared.txt"), "base\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "init");

      const mgr = new WorktreeManager({ env: gitEnv });
      const { worktreePath, branchName } = mgr.createWorktree(repo, "main", "t1", "m1");

      // Dirty untracked file in base repo blocks merge
      writeFileSync(join(repo, "untracked.txt"), "local\n");
      writeFileSync(join(worktreePath, "worker.txt"), "worker\n");
      expect(() => mgr.mergeWorktree(repo, worktreePath, branchName, "main")).toThrow(/clean/);
      expect(readFileSync(join(repo, "untracked.txt"), "utf8")).toBe("local\n");
      rmSync(join(repo, "untracked.txt"));

      // Add/add conflict with untracked file in worktree vs committed file on main
      writeFileSync(join(repo, "collide.txt"), "from-main\n");
      git(repo, "add", "collide.txt");
      git(repo, "commit", "-qm", "main-collide");
      const mainHead = git(repo, "rev-parse", "HEAD");
      writeFileSync(join(worktreePath, "collide.txt"), "from-worker\n");

      const res = mgr.mergeWorktree(repo, worktreePath, branchName, "main");
      expect(res.merged).toBe(false);
      expect(res.conflictFiles).toEqual(["collide.txt"]);
      expect(git(repo, "rev-parse", "HEAD")).toBe(mainHead);
      expect(git(repo, "status", "--porcelain")).toBe("");
      expect(existsSync(join(repo, ".git/MERGE_HEAD"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("handles rapid PTY output stress, kill -> TERMINATED, and unexpected exit -> CRASHED", async () => {
    const db = new SwarmDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "swarm-pty-stress-"));
    const profile = db.createProfile({
      name: "Sh", binaryPath: "/bin/sh", cliType: "agy", tier: "T2_BUILDER", env: { PS1: "" },
    });
    const team = db.createTeam({ name: "T", repoPath: cwd });
    const mCrash = db.createMember(team.id, { profileId: profile.id, role: "BUILDER", name: "Crasher" }).id;
    const mKill = db.createMember(team.id, { profileId: profile.id, role: "BUILDER", name: "Killer" }).id;
    const supervisor = new PtySupervisor({
      db, adapters: new AdapterRegistry(), getDaemonUrl: () => "http://127.0.0.1:4318",
      getMemberToken: () => "tok",
    });
    try {
      supervisor.startMember(mCrash);
      supervisor.write(mCrash, "i=0; while [ $i -lt 500 ]; do echo \"line-$i-0123456789abcdef\"; i=$((i+1)); done; exit 9\r");
      await expect.poll(() => db.getMember(mCrash)?.lifecycleState, { timeout: 5000 }).toBe("CRASHED");
      expect(supervisor.getBuffer(mCrash).byteLength).toBeLessThanOrEqual(64 * 1024);
      expect(supervisor.getBuffer(mCrash).getSnapshot()).toContain("line-499-0123456789abcdef");

      supervisor.startMember(mKill);
      supervisor.write(mKill, "echo alive\r");
      await expect.poll(() => supervisor.getBuffer(mKill).getSnapshot()).toContain("alive");
      expect(supervisor.kill(mKill).lifecycleState).toBe("TERMINATED");
      expect(supervisor.isRunning(mKill)).toBe(false);
    } finally {
      supervisor.killAll();
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("fuzzes shim dialect edge cases: malformed JSON, >2MiB, missing URL, fail-closed, Codex reason, AGY strict keys", async () => {
    async function runShim(input: string, env: NodeJS.ProcessEnv, explicitCliType?: string, fetchImpl?: typeof fetch) {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const code = await runHookCli({
        explicitCliType,
        env,
        stdin: Readable.from([input]),
        stdout,
        stderr,
        fetchImpl: fetchImpl ?? vi.fn(async () => Response.json({ action: "allow" })),
      });
      return { code, out: stdout.read()?.toString() ?? "", err: stderr.read()?.toString() ?? "" };
    }

    // >2 MiB stdin
    const big = "x".repeat(2 * 1024 * 1024 + 1);
    expect(await runShim(big, { SWARM_WEBHOOK_URL: "http://127.0.0.1/h" })).toMatchObject({ code: 0, out: "{}\n" });
    expect(await runShim(big, { SWARM_WEBHOOK_URL: "http://127.0.0.1/h", SWARM_FAIL_CLOSED: "1" })).toMatchObject({ code: 1, out: "{}\n" });

    // Malformed JSON + missing URL
    expect(await runShim("{bad", { SWARM_WEBHOOK_URL: "http://127.0.0.1/h", SWARM_FAIL_CLOSED: "1" })).toMatchObject({ code: 1, out: "{}\n" });
    expect(await runShim('{"hook_event_name":"PreToolUse"}', { SWARM_FAIL_CLOSED: "1" })).toMatchObject({
      code: 1,
      out: '{"decision":"block","reason":"Webhook failed"}\n',
    });

    // Empty reason on Codex block/continue falls back to non-empty reason
    expect(formatCliOutput("codex", { hook_event_name: "PreToolUse" }, { action: "block", reason: "" })).toEqual({
      decision: "block",
      reason: "Blocked by swarm-it policy",
    });
    expect(formatCliOutput("codex", { hook_event_name: "Stop" }, { action: "continue", reason: "", injectMessage: "" })).toEqual({
      decision: "block",
      reason: "Continue task",
    });

    // AGY strict protojson keys check across all events/decisions (zero unknown keys)
    const allowedAgyKeys: Record<string, Set<string>> = {
      PreToolUse: new Set(["decision", "reason"]),
      Stop: new Set(["decision", "reason"]),
      SessionStart: new Set(["injectSteps"]),
      PreInvocation: new Set(["injectSteps"]),
      PostToolUse: new Set([]),
    };
    for (const eventName of Object.keys(allowedAgyKeys)) {
      for (const action of ["allow", "block", "deny", "continue"] as const) {
        const out = formatCliOutput("agy", { hookEventName: eventName }, { action, reason: "r", injectMessage: "m" });
        for (const key of Object.keys(out)) {
          expect(allowedAgyKeys[eventName].has(key)).toBe(true);
        }
      }
    }
  });

  it("BUG: Codex block/continue with whitespace-only reason fails non-empty reason requirement", () => {
    const out = formatCliOutput("codex", { hook_event_name: "PreToolUse" }, { action: "block", reason: "   " });
    expect(String(out.reason).trim().length).toBeGreaterThan(0);
  });
});
