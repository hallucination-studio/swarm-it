import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AdapterRegistry, OutputRingBuffer, PtySupervisor, SwarmDatabase } from "../../src/index.js";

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

it("spawns a real /bin/sh, bounds output, detects crashes and distinguishes intentional kills", async () => {
  const db = new SwarmDatabase();
  const cwd = mkdtempSync(join(tmpdir(), "swarm-pty-"));
  const profile = db.createProfile({
    name: "Shell", binaryPath: "/bin/sh", cliType: "agy", tier: "T2_BUILDER",
    env: { SWARM_TOKEN: "overridden", TEST_VALUE: "from-profile", PS1: "" },
  });
  const team = db.createTeam({ name: "Team", repoPath: cwd });
  const { id } = db.createMember(team.id, { profileId: profile.id, role: "BUILDER", name: "Worker" });
  const states: string[] = [];
  const supervisor = new PtySupervisor({
    db, adapters: new AdapterRegistry(), getDaemonUrl: () => "http://127.0.0.1:4318",
    getMemberToken: () => "issued", onStateChanged: next => states.push(next.lifecycleState),
  });
  try {
    expect(supervisor.startMember(id).pid).toBeGreaterThan(0);
    expect(existsSync(join(cwd, ".agents/hooks.json"))).toBe(true);
    const buffer = supervisor.getBuffer(id);
    supervisor.resize(id, 100, 30);
    supervisor.write(id, 'echo "$TEST_VALUE:$SWARM_TOKEN:$SWARM_CLI_TYPE:$SWARM_WEBHOOK_URL"; stty size\r');
    await expect.poll(() => buffer.getSnapshot()).toContain(
      "from-profile:issued:agy:http://127.0.0.1:4318/api/webhooks/lifecycle/" + id);
    await expect.poll(() => buffer.getSnapshot()).toContain("30 100");
    supervisor.write(id, "printf '%070000d' 0; echo tail-marker; exit 7\r");
    await expect.poll(() => db.getMember(id)?.lifecycleState, { timeout: 4000 }).toBe("CRASHED");
    expect(db.getMember(id)).toMatchObject({ pid: null, lastError: expect.stringContaining("7") });
    expect(buffer.byteLength).toBe(65536);
    expect(buffer.getSnapshot().replace(/^0+/, "")).toMatch(/^tail-marker\r?\n(exit\r?\n)?$/);
    expect(supervisor.isRunning(id)).toBe(false);
    expect(supervisor.startMember(id).lifecycleState).toBe("SPAWNING");
    expect(supervisor.kill(id)).toMatchObject({ lifecycleState: "TERMINATED", pid: null });
    supervisor.startMember(id);
    supervisor.wakeMember(id, "echo restart-ok");
    await expect.poll(() => buffer.getSnapshot()).toContain("restart-ok");
    expect(db.getMember(id)?.lifecycleState).toBe("WORKING");
    supervisor.killAll();
    expect(supervisor.isRunning(id)).toBe(false);
    expect(states).toEqual(["CRASHED", "SPAWNING", "TERMINATED", "SPAWNING", "WORKING", "TERMINATED"]);
  } finally {
    supervisor.killAll();
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
