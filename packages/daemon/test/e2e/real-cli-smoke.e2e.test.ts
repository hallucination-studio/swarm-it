import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { WsEventEnvelopeSchema, type WsEventEnvelope } from "@swarm-it/protocol";
import { buildMemberEnv, createDaemonServer, type DaemonServer } from "../../src/index.js";

const CODEX_BIN = "/opt/homebrew/bin/codex";
const AGY_BIN = "/Users/murphy/.local/bin/agy";
const repoRoot = resolve(import.meta.dirname, "../../../..");
const shimCliPath = join(repoRoot, "packages/shim/dist/cli.js");
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };

function runGit(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=swarm-smoke", "-c", "user.email=smoke@swarm.local", ...args], {
    cwd,
    env: gitEnv,
    stdio: "pipe",
  });
}

async function runCliProcess(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) {
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  let authBlocked = false;

  const checkAuth = (chunk: string) => {
    if (/Authentication required|Please sign in/i.test(chunk)) {
      authBlocked = true;
      child.kill("SIGTERM");
    }
  };

  child.stdout.setEncoding("utf8").on("data", chunk => {
    stdout += chunk;
    checkAuth(chunk);
  });
  child.stderr.setEncoding("utf8").on("data", chunk => {
    stderr += chunk;
    checkAuth(chunk);
  });

  const timer = setTimeout(() => {
    child.kill("SIGTERM");
  }, timeoutMs);

  const [code, signal] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
  clearTimeout(timer);
  return { code, signal, stdout, stderr, authBlocked };
}

describe.runIf(process.env.SWARM_REAL_CLI_SMOKE === "1")("Real CLI Hook E2E Smoke", () => {
  const tempDirs: string[] = [];
  const daemons: DaemonServer[] = [];

  afterAll(async () => {
    for (const daemon of daemons) {
      await daemon.stop();
    }
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function setupSmokeEnv(cliType: "codex" | "agy", binaryPath: string) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), `swarm-real-${cliType}-`)));
    tempDirs.push(root);
    const repoDir = join(root, "repo");
    execFileSync("mkdir", ["-p", repoDir]);
    runGit(repoDir, "init", "-q", "-b", "main");
    writeFileSync(join(repoDir, "marker.txt"), "SWARM_SMOKE_NONCE=REAL_HOOK_42\n");
    runGit(repoDir, "add", ".");
    runGit(repoDir, "commit", "-qm", "initial marker");

    const daemon = createDaemonServer({
      port: 0,
      gitOptions: { env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
      adapterOptions: { shimCliPath },
    });
    daemons.push(daemon);
    const port = await daemon.start(0);
    const baseUrl = `http://127.0.0.1:${port}`;

    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const wsEvents: WsEventEnvelope[] = [];
    socket.on("message", raw => {
      wsEvents.push(WsEventEnvelopeSchema.parse(JSON.parse(raw.toString())));
    });
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "subscribe" }));
    const pong = once(socket, "pong");
    socket.send(JSON.stringify({ type: "ping" }));
    await pong;

    const profile = daemon.db.createProfile({
      name: `Real ${cliType}`,
      cliType,
      binaryPath,
      tier: "T2_BUILDER",
    });
    const team = daemon.db.createTeam({
      name: `Real ${cliType} Team`,
      repoPath: repoDir,
      baseBranch: "main",
    });

    const createMemberRes = await fetch(`${baseUrl}/api/teams/${team.id}/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profileId: profile.id, name: `${cliType}-worker`, role: "BUILDER" }),
    });
    expect(createMemberRes.status).toBe(201);
    const member = (await createMemberRes.json()) as { id: string; worktreePath: string };

    const taskRes = await fetch(`${baseUrl}/api/teams/${team.id}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Read marker and write output.txt",
        specMarkdown: "Read marker.txt and write output.txt",
        allowedPaths: ["output.txt"],
        verifyCommand: "test -s output.txt",
      }),
    });
    expect(taskRes.status).toBe(201);
    const task = (await taskRes.json()) as { id: string };

    const assignRes = await fetch(`${baseUrl}/api/tasks/${task.id}/assign`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberId: member.id }),
    });
    expect(assignRes.status).toBe(200);

    // Queue a Mailbox message so first Stop returns synchronous continuation (Turn 2)
    const mailRes = await fetch(`${baseUrl}/api/teams/${team.id}/mailbox`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        toMemberId: member.id,
        taskId: task.id,
        content: "Append STAGE_2 on a new line to output.txt, then stop.",
      }),
    });
    expect(mailRes.status).toBe(201);

    const token = daemon.webhookEngine.getToken(member.id)!;
    const hookConfigPath = daemon.adapters.get(cliType).injectHooks(member.worktreePath, { shimCliPath });
    const env = buildMemberEnv(profile, member.id, token, baseUrl, member.worktreePath, { shimCliPath });

    return { daemon, profile, team, member, task, socket, wsEvents, hookConfigPath, env, baseUrl };
  }

  it("runs real codex CLI with injected .codex/hooks.json and synchronous Stop continuation", async () => {
    expect(existsSync(CODEX_BIN)).toBe(true);
    const { daemon, team, member, task, socket, wsEvents, hookConfigPath, env } =
      await setupSmokeEnv("codex", CODEX_BIN);

    try {
      expect(existsSync(hookConfigPath)).toBe(true);
      const hooksJson = JSON.parse(readFileSync(hookConfigPath, "utf8"));
      expect(hooksJson.hooks.SessionStart[0].hooks[0].command).toContain("hook codex");

      const prompt =
        "Read marker.txt using a shell command and write its exact contents to output.txt, then stop.";
      const result = await runCliProcess(
        CODEX_BIN,
        [
          "exec",
          "--enable",
          "hooks",
          "--dangerously-bypass-hook-trust",
          "--dangerously-bypass-approvals-and-sandbox",
          "--ephemeral",
          "-C",
          member.worktreePath,
          prompt,
        ],
        member.worktreePath,
        env,
        120_000,
      );

      expect(result.code, `codex exited ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);

      const lifecycleEvents = daemon.db.listLifecycleEvents(team.id, member.id);
      const kinds = lifecycleEvents.map(e => e.eventKind);
      const states = wsEvents
        .filter(
          (e): e is Extract<WsEventEnvelope, { type: "member.state_changed" }> =>
            e.type === "member.state_changed" && e.memberId === member.id,
        )
        .map(e => e.nextState);

      console.info("[codex smoke] event kinds:", kinds);
      console.info("[codex smoke] lifecycle states:", states);
      console.info(
        "[codex smoke] stop decisions:",
        lifecycleEvents.filter(e => e.eventKind === "stop").map(e => e.decisionAction),
      );
      console.info("[codex smoke] member lastError:", daemon.db.getMember(member.id)?.lastError);

      expect(kinds, `No hooks received.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toContain("session_start");
      if (lifecycleEvents.some(e => e.eventKind === "turn_start")) {
        expect(kinds).toContain("turn_start");
      }
      expect(kinds).toContain("pre_tool_use");
      expect(kinds).toContain("post_tool_use");
      expect(kinds.filter(k => k === "stop").length).toBeGreaterThanOrEqual(2);

      // First Stop must have returned synchronous continuation ("continue" -> codex {"decision":"block"}),
      // and final Stop must allow transition to IDLE.
      const stopDecisions = lifecycleEvents.filter(e => e.eventKind === "stop").map(e => e.decisionAction);
      expect(stopDecisions[0]).toBe("continue");
      expect(stopDecisions[stopDecisions.length - 1]).toBe("allow");

      expect(states).toContain("READY");
      expect(states).toContain("WORKING");
      expect(states).toContain("TOOL_ACTIVE");
      expect(states).toContain("VERIFYING_STOP");
      expect(states[states.length - 1]).toBe("IDLE");

      const outputFile = readFileSync(join(member.worktreePath, "output.txt"), "utf8");
      expect(outputFile).toContain("REAL_HOOK_42");
      expect(outputFile).toContain("STAGE_2");
      expect(daemon.db.getTask(task.id)?.status).toBe("DONE");
    } finally {
      socket.close();
    }
  }, 150_000);

  it("runs real agy CLI with injected .agents/hooks.json and synchronous Stop continuation", async () => {
    expect(existsSync(AGY_BIN)).toBe(true);
    const { daemon, team, member, task, socket, wsEvents, hookConfigPath, env } =
      await setupSmokeEnv("agy", AGY_BIN);

    try {
      expect(existsSync(hookConfigPath)).toBe(true);
      const hooksJson = JSON.parse(readFileSync(hookConfigPath, "utf8"));
      expect(hooksJson["swarm-it"].SessionStart[0].command).toContain("hook agy");

      const prompt =
        "Read marker.txt and write its exact contents to output.txt, then stop.";
      const result = await runCliProcess(
        AGY_BIN,
        [
          "-p",
          prompt,
          "--no-server",
          "--model",
          "gemini-4-hydrogen-low",
          "--dangerously-skip-permissions",
          "--mode",
          "auto",
          "--new-project",
          "--print-timeout",
          "60s",
        ],
        member.worktreePath,
        env,
        90_000,
      );

      if (result.authBlocked) {
        throw new Error(
          `agy CLI is not authenticated on this host (failed fast instead of waiting for OAuth login).\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        );
      }

      expect(result.code, `agy exited ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);

      const lifecycleEvents = daemon.db.listLifecycleEvents(team.id, member.id);
      const kinds = lifecycleEvents.map(e => e.eventKind);
      const states = wsEvents
        .filter(
          (e): e is Extract<WsEventEnvelope, { type: "member.state_changed" }> =>
            e.type === "member.state_changed" && e.memberId === member.id,
        )
        .map(e => e.nextState);

      console.info("[agy smoke] event kinds:", kinds);
      console.info("[agy smoke] lifecycle states:", states);
      console.info(
        "[agy smoke] stop decisions:",
        lifecycleEvents.filter(e => e.eventKind === "stop").map(e => e.decisionAction),
      );

      expect(kinds, `No hooks received.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toContain("session_start");
      if (lifecycleEvents.some(e => e.eventKind === "turn_start")) {
        expect(kinds).toContain("turn_start");
      }
      expect(kinds).toContain("pre_tool_use");
      expect(kinds).toContain("post_tool_use");
      expect(kinds.filter(k => k === "stop").length).toBeGreaterThanOrEqual(2);

      const stopDecisions = lifecycleEvents.filter(e => e.eventKind === "stop").map(e => e.decisionAction);
      expect(stopDecisions[0]).toBe("continue");
      expect(stopDecisions[stopDecisions.length - 1]).toBe("allow");

      expect(states[states.length - 1]).toBe("IDLE");
      const outputFile = readFileSync(join(member.worktreePath, "output.txt"), "utf8");
      expect(outputFile).toContain("REAL_HOOK_42");
      expect(outputFile).toContain("STAGE_2");
      expect(daemon.db.getTask(task.id)?.status).toBe("DONE");
    } finally {
      socket.close();
    }
  }, 150_000);
});
