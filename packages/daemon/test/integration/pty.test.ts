import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IPty, spawn } from "node-pty";
import { expect, it, vi } from "vitest";
import type { CliType } from "@swarm-it/protocol";
import {
  AdapterRegistry,
  OutputRingBuffer,
  PtyConflictError,
  PtySupervisor,
  SwarmDatabase,
  type CliLaunchConfig,
} from "../../src/index.js";

it("retains complete UTF-8 code points when the byte ring wraps or a chunk exceeds capacity", () => {
  const buffer = new OutputRingBuffer(6);
  buffer.append("abcde");
  buffer.append("界");
  expect(buffer.getSnapshot()).toBe("cde界");
  buffer.append("🚀");
  expect(buffer.getSnapshot()).toBe("🚀");
  expect(buffer.byteLength).toBe(4);
  buffer.append("123456789");
  expect(buffer.getSnapshot()).toBe("456789");
  buffer.clear();
  expect(buffer.byteLength).toBe(0);
  expect(buffer.getSnapshot()).toBe("");
});

it("spawns stateless PTY pulses with SWARM_NODE_ID, bounds output, and supports circuitBreak & kill", async () => {
  const db = new SwarmDatabase();
  const cwd = mkdtempSync(join(tmpdir(), "swarm-pty-"));
  const run = db.createRun({ title: "PTY Run", requirement: "Run shell", repoPath: cwd, cliType: "agy" });
  const node = db.createNode(run.id, { kind: "LEAF", title: "Slice 1", prompt: "Build slice 1" });
  const { id } = db.createMember(run.id, {
    nodeId: node.id,
    pulseKind: "IMPLEMENT",
    role: "BUILDER",
    name: "Pulse-1",
    cliType: "agy",
    status: "SPAWNING",
  });
  const statuses: string[] = [];
  const supervisor = new PtySupervisor({
    db,
    adapters: new AdapterRegistry(),
    getDaemonUrl: () => "http://127.0.0.1:4318",
    getMemberToken: () => "issued",
    onMemberUpdated: next => statuses.push(next.status),
  });
  const config: CliLaunchConfig = {
    cliType: "agy",
    binaryPath: "/bin/sh",
    env: { SWARM_TOKEN: "overridden", TEST_VALUE: "from-config", PS1: "" },
  };
  try {
    expect(supervisor.startPulse(id, config).pid).toBeGreaterThan(0);
    expect(existsSync(join(cwd, ".agents/hooks.json"))).toBe(true);
    const buffer = supervisor.getBuffer(id);
    supervisor.resize(id, 100, 30);
    supervisor.write(
      id,
      'echo "$TEST_VALUE:$SWARM_TOKEN:$SWARM_CLI_TYPE:$SWARM_RUN_ID:$SWARM_NODE_ID:$SWARM_PULSE_KIND"; stty size\r',
    );
    await expect.poll(() => buffer.getSnapshot()).toContain(
      `from-config:issued:agy:${run.id}:${node.id}:IMPLEMENT`,
    );
    await expect.poll(() => buffer.getSnapshot()).toContain("30 100");
    supervisor.write(id, "printf '%070000d' 0; echo tail-marker; exit 7\r");
    await expect.poll(() => db.getMember(id)?.status, { timeout: 4000 }).toBe("FAILED");
    expect(buffer.byteLength).toBe(65536);

    supervisor.startPulse(id, config);
    const broken = supervisor.circuitBreak(id, "Repeated tool errors");
    expect(broken).toMatchObject({
      status: "CIRCUIT_BROKEN",
      circuitBreakReason: "Repeated tool errors",
      pid: null,
    });
    expect(supervisor.isRunning(id)).toBe(false);

    supervisor.startPulse(id, config);
    expect(supervisor.kill(id)).toMatchObject({ status: "TERMINATED", pid: null });
    expect(statuses).toEqual([
      "SPAWNING",
      "FAILED",
      "SPAWNING",
      "CIRCUIT_BROKEN",
      "SPAWNING",
      "TERMINATED",
    ]);
  } finally {
    supervisor.killAll();
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("rejects bare Codex exec before launching a PTY", () => {
  const db = new SwarmDatabase();
  const cwd = mkdtempSync(join(tmpdir(), "swarm-pty-exec-"));
  const run = db.createRun({ title: "Exec", requirement: "Req", repoPath: cwd, cliType: "codex" });
  const member = db.createMember(run.id, { role: "BUILDER", name: "Pulse", cliType: "codex", status: "SPAWNING" });
  const supervisor = new PtySupervisor({
    db,
    adapters: new AdapterRegistry(),
    getDaemonUrl: () => "http://127.0.0.1:4318",
    getMemberToken: () => "tok",
  });
  try {
    expect(() =>
      supervisor.startPulse(member.id, { cliType: "codex", binaryPath: "/bin/sh", args: ["exec", "--json"] }, {
        initialPrompt: "   ",
      }),
    ).toThrow(PtyConflictError);
    expect(supervisor.isRunning(member.id)).toBe(false);
  } finally {
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

async function captureLaunch(cliType: CliType, binaryPath: string) {
  const db = new SwarmDatabase();
  const cwd = mkdtempSync(join(tmpdir(), "swarm-pty-cap-"));
  const run = db.createRun({ title: "Cap", requirement: "Req", repoPath: cwd, cliType });
  const member = db.createMember(run.id, { role: "BUILDER", name: "Pulse", cliType, status: "SPAWNING" });
  const write = vi.fn();
  let exit: () => void = () => {};
  const ptySpawn = vi.fn<typeof spawn>(() => ({
    pid: 123,
    write,
    kill: vi.fn(),
    onData: vi.fn(),
    onExit(callback: (event: { exitCode: number }) => void) {
      exit = () => callback({ exitCode: 1 });
    },
  } as unknown as IPty));
  const supervisor = new PtySupervisor({
    db,
    adapters: new AdapterRegistry(),
    ptySpawn,
    getDaemonUrl: () => "http://127.0.0.1",
    getMemberToken: () => "token",
  });
  const initialPrompt = "First line\necho do-not-execute";
  const launched = supervisor.startPulse(
    member.id,
    { cliType, binaryPath, args: cliType === "codex" ? ["exec"] : [] },
    { initialPrompt },
  );
  expect(launched.status).toBe("ACTIVE");
  const [command, args, options] = ptySpawn.mock.calls[0];
  expect(command).toBe(binaryPath);
  expect(options?.env?.SWARM_INITIAL_PROMPT).toBe(initialPrompt);
  expect(supervisor.getInitialPrompt(member.id)).toBe(initialPrompt);
  return {
    args,
    write,
    initialPrompt,
    supervisor,
    id: member.id,
    exit: () => exit(),
    cleanup: () => {
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

it.each(["codex", "agy", "pi"] as const)("passes an explicit initial prompt through the %s adapter", async cliType => {
  const { args, write, initialPrompt, supervisor, id, exit, cleanup } = await captureLaunch(cliType, "/bin/" + cliType);
  try {
    if (cliType === "pi") {
      expect(args).not.toContain(initialPrompt);
      expect(write).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "prompt", message: initialPrompt }) + "\n");
    } else {
      expect(args?.slice(-2)).toEqual([cliType === "agy" ? "-p" : "exec", initialPrompt]);
      expect(write).not.toHaveBeenCalled();
    }
    exit();
    expect(supervisor.getInitialPrompt(id)).toBeUndefined();
  } finally {
    cleanup();
  }
});
