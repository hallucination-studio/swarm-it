import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  LifecycleStateSchema,
  TaskSchema,
  TeamMemberSchema,
  WsEventEnvelopeSchema,
  type LifecycleState,
  type WsClientMessage,
  type WsEventEnvelope,
} from "@swarm-it/protocol";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const daemonCliPath = join(repoRoot, "packages/daemon/dist/cli.js");
const webDistDir = join(repoRoot, "apps/web/dist");
const shimCliPath = join(repoRoot, "packages/shim/dist/cli.js");
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };

function runGit(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=swarm-e2e", "-c", "user.email=e2e@swarm.local", ...args], {
    cwd,
    env: gitEnv,
    stdio: "pipe",
  });
}

async function waitFor<T>(predicate: () => T | undefined | false, description: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 25));
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

async function startBuiltDaemon(dbPath: string) {
  if (!existsSync(daemonCliPath)) throw new Error(`Built daemon CLI not found at ${daemonCliPath}`);
  if (!existsSync(join(webDistDir, "index.html"))) throw new Error(`Built web dist not found at ${webDistDir}`);

  const child = spawn(
    process.execPath,
    [daemonCliPath, "--port", "0", "--db", dbPath, "--static-dir", webDistDir],
    {
      cwd: repoRoot,
      env: gitEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stderr = "";
  child.stderr.on("data", chunk => {
    stderr += chunk.toString();
  });

  const port = await new Promise<number>((resolvePort, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for SWARM_DAEMON_READY. stderr:\n${stderr}`));
    }, 10_000);

    const rl = createInterface({ input: child.stdout });
    rl.on("line", line => {
      const match = /^SWARM_DAEMON_READY port=(\d+)$/.exec(line.trim());
      if (match) {
        clearTimeout(timer);
        rl.close();
        resolvePort(Number(match[1]));
      }
    });

    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      rl.close();
      reject(new Error(`Daemon exited prematurely (code=${code}, signal=${signal}). stderr:\n${stderr}`));
    });
  });

  return { child, port };
}

async function stopChild(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([
    once(child, "exit").then(() => true),
    new Promise<false>(resolveDelay => setTimeout(() => resolveDelay(false), 5_000)),
  ]);
  if (!exited && child.exitCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}

describe("Web + Daemon E2E", () => {
  let daemonProc: ChildProcess | undefined;
  let socket: WebSocket | undefined;
  const tempRoot = mkdtempSync(join(tmpdir(), "swarm-web-daemon-e2e-"));

  afterAll(async () => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close();
    }
    await stopChild(daemonProc);
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("serves web dist, handles REST/WS lifecycle, PTY I/O, worktree isolation, and hooks", async () => {
    const dbPath = join(tempRoot, "swarm.sqlite");
    const repoDir = join(tempRoot, "repo");
    const payloadsDir = join(tempRoot, "payloads");
    execFileSync("mkdir", ["-p", repoDir, payloadsDir]);

    runGit(repoDir, "init", "-q", "-b", "main");
    writeFileSync(join(repoDir, "README.md"), "# E2E Repo\n");
    runGit(repoDir, "add", ".");
    runGit(repoDir, "commit", "-qm", "initial commit");

    const started = await startBuiltDaemon(dbPath);
    daemonProc = started.child;
    const baseUrl = `http://127.0.0.1:${started.port}`;

    // 1. Verify static Web UI and /api/health
    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('<div id="root">');

    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true });

    async function api<T = unknown>(
      method: "GET" | "POST" | "PATCH" | "DELETE",
      path: string,
      body?: unknown,
      expectedStatus = 200,
    ): Promise<T> {
      const res = await fetch(`${baseUrl}/api${path}`, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      expect(res.status, `${method} ${path} -> ${text}`).toBe(expectedStatus);
      return (text ? JSON.parse(text) : undefined) as T;
    }

    // 2. Create Profile and Team via REST
    const profile = await api<{ id: string }>("POST", "/profiles", {
      name: "Shell Mock AGY",
      cliType: "agy",
      binaryPath: "/bin/sh",
      tier: "T2_BUILDER",
    }, 201);

    const team = await api<{ id: string }>("POST", "/teams", {
      name: "E2E Control Plane Team",
      repoPath: repoDir,
      baseBranch: "main",
    }, 201);

    // 3. Connect WS client and subscribe to teamId
    socket = new WebSocket(`ws://127.0.0.1:${started.port}/ws`);
    const events: WsEventEnvelope[] = [];
    socket.on("message", raw => {
      events.push(WsEventEnvelopeSchema.parse(JSON.parse(raw.toString())));
    });
    await once(socket, "open");

    const sendWs = (msg: WsClientMessage) => socket!.send(JSON.stringify(msg));
    sendWs({ type: "subscribe", teamId: team.id });
    const pongWait = once(socket, "pong");
    sendWs({ type: "ping" });
    await pongWait;

    // 4. Create Member (creates Git worktree) and Tasks via REST
    const member = TeamMemberSchema.parse(
      await api("POST", `/teams/${team.id}/members`, {
        profileId: profile.id,
        name: "Builder-1",
        role: "BUILDER",
      }, 201),
    );
    expect(member.lifecycleState).toBe("SPAWNING");
    expect(member.worktreePath).toBeTruthy();
    expect(existsSync(member.worktreePath!)).toBe(true);
    expect(member.branchName).toBe(`swarm/${team.id}/${member.id}`);

    const initialStateEvent = await waitFor(
      () => events.find(e => e.type === "member.state_changed" && e.memberId === member.id),
      "initial member.state_changed event",
    );
    expect(initialStateEvent).toMatchObject({ nextState: "SPAWNING" });

    const task1 = TaskSchema.parse(
      await api("POST", `/teams/${team.id}/tasks`, {
        title: "Create hello.txt",
        specMarkdown: "Write hello into hello.txt",
        allowedPaths: ["hello.txt"],
        verifyCommand: "grep -q hello hello.txt",
      }, 201),
    );
    const task2 = TaskSchema.parse(
      await api("POST", `/teams/${team.id}/tasks`, {
        title: "Dependent task",
        specMarkdown: "Runs after task1",
        dependsOn: [task1.id],
      }, 201),
    );
    expect(task2.status).toBe("PENDING");

    const assignedTask = TaskSchema.parse(
      await api("POST", `/tasks/${task1.id}/assign`, { memberId: member.id }),
    );
    expect(assignedTask.status).toBe("IN_PROGRESS");

    // 5. Start member PTY and verify WS pty_data + pty.input
    const startedMember = TeamMemberSchema.parse(await api("POST", `/members/${member.id}/start`));
    expect(startedMember.pid).toBeGreaterThan(0);

    const hooksJsonPath = join(member.worktreePath!, ".agents", "hooks.json");
    expect(existsSync(hooksJsonPath)).toBe(true);
    const hooksConfig = JSON.parse(readFileSync(hooksJsonPath, "utf8"));
    expect(hooksConfig["swarm-it"].SessionStart[0].command).toContain("hook agy");

    const ptyOutput = () =>
      events
        .filter((e): e is Extract<WsEventEnvelope, { type: "member.pty_data" }> =>
          e.type === "member.pty_data" && e.memberId === member.id)
        .map(e => e.chunk)
        .join("");

    sendWs({ type: "pty.input", memberId: member.id, data: "echo E2E_PTY_READY\r" });
    await waitFor(() => ptyOutput().includes("E2E_PTY_READY"), "PTY echo output over WebSocket");

    // 6. Trigger Lifecycle Webhooks from inside the PTY using the injected shim & env
    const runHookViaPty = async (
      filename: string,
      payload: Record<string, unknown>,
      expectedNextState: LifecycleState,
    ) => {
      const payloadFile = join(payloadsDir, filename);
      writeFileSync(payloadFile, JSON.stringify(payload));
      const beforeCount = events.filter(
        e => e.type === "member.state_changed" && e.memberId === member.id,
      ).length;
      sendWs({
        type: "pty.input",
        memberId: member.id,
        data: `node "${shimCliPath}" hook agy < "${payloadFile}"\r`,
      });
      return waitFor(() => {
        const stateEvents = events.filter(
          (e): e is Extract<WsEventEnvelope, { type: "member.state_changed" }> =>
            e.type === "member.state_changed" && e.memberId === member.id,
        );
        return stateEvents.slice(beforeCount).find(e => e.nextState === expectedNextState);
      }, `member.state_changed -> ${expectedNextState}`);
    };

    const convId = "e2e-conv-1";
    await runHookViaPty(
      "1-session-start.json",
      { hookEventName: "SessionStart", conversationId: convId, cwd: member.worktreePath },
      "READY",
    );
    await runHookViaPty(
      "2-turn-start.json",
      { hookEventName: "PreInvocation", conversationId: convId, invocationNum: 0, initialNumSteps: 0 },
      "WORKING",
    );
    await runHookViaPty(
      "3-pre-tool.json",
      {
        hookEventName: "PreToolUse",
        conversationId: convId,
        toolCall: { id: "tc-1", name: "write_to_file", args: { TargetFile: "hello.txt" } },
        stepIdx: 0,
      },
      "TOOL_ACTIVE",
    );
    await runHookViaPty(
      "4-post-tool.json",
      {
        hookEventName: "PostToolUse",
        conversationId: convId,
        toolCall: { id: "tc-1", name: "write_to_file", args: { TargetFile: "hello.txt" } },
        stepIdx: 0,
      },
      "WORKING",
    );

    // Create the expected deliverable in the worktree via PTY before Stop
    sendWs({ type: "pty.input", memberId: member.id, data: "echo hello > hello.txt && echo WROTE_HELLO\r" });
    await waitFor(() => ptyOutput().includes("WROTE_HELLO"), "file creation inside PTY");

    await runHookViaPty(
      "5-stop.json",
      {
        hookEventName: "Stop",
        conversationId: convId,
        executionNum: 0,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      },
      "IDLE",
    );

    const observedStates = events
      .filter(
        (e): e is Extract<WsEventEnvelope, { type: "member.state_changed" }> =>
          e.type === "member.state_changed" && e.memberId === member.id,
      )
      .map(e => LifecycleStateSchema.parse(e.nextState));

    expect(observedStates).toEqual([
      "SPAWNING",
      "READY",
      "WORKING",
      "TOOL_ACTIVE",
      "WORKING",
      "VERIFYING_STOP",
      "IDLE",
    ]);

    // Verify Task 1 completed and Task 2 became READY via WS
    await waitFor(
      () => events.some(e => e.type === "task.updated" && e.task.id === task1.id && e.task.status === "DONE"),
      "task1 DONE event",
    );
    await waitFor(
      () => events.some(e => e.type === "task.updated" && e.task.id === task2.id && e.task.status === "READY"),
      "task2 READY event",
    );

    // Cleanly kill member PTY before teardown
    const killed = TeamMemberSchema.parse(await api("POST", `/members/${member.id}/kill`));
    expect(killed.lifecycleState).toBe("TERMINATED");
  }, 30_000);
});
