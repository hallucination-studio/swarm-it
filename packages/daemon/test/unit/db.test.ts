import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SwarmDatabase } from "../../src/db/index.js";

describe("SwarmDatabase (AND-OR Frontier Graph & Falsification Ledger)", () => {
  let db: SwarmDatabase;
  let runId: string;

  beforeEach(() => {
    db = new SwarmDatabase();
    const run = db.createRun({
      externalRunId: "ext-run-1",
      title: "Frontier Engine",
      requirement: "Explore and build sharded store",
      repoPath: "/repo",
      cliType: "codex",
      mode: "EXPLORE_OR",
      maxConcurrency: 6,
      candidateCount: 3,
    });
    runId = run.id;
  });

  afterEach(() => db.close());

  it("creates parent directories, enables WAL, foreign keys and busy timeout, and persists", () => {
    const root = mkdtempSync(join(tmpdir(), "swarm-db-"));
    const path = join(root, "state", "swarm.db");
    let disk = new SwarmDatabase(path);
    try {
      expect(disk.db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      expect(disk.db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      expect(disk.db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
      const run = disk.createRun({ title: "Saved", requirement: "Persist run", cliType: "pi" });
      disk.close();
      disk = new SwarmDatabase(path);
      expect(disk.getRun(run.id)).toEqual(run);
    } finally {
      disk.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stores frontier nodes, competing proposals, falsification ledger entries, pulses, and cascades deletes", () => {
    expect(db.getRunByExternalId("ext-run-1")?.id).toBe(runId);

    const rootNode = db.createNode(runId, {
      kind: "OR",
      status: "RUNNING",
      title: "Root OR Exploration",
      prompt: "Compare approaches",
      candidateCount: 2,
      contract: {
        allowedPaths: ["src/**"],
        verifyCommand: "pnpm test",
        maxToolCalls: 20,
        maxErrorStreak: 3,
      },
    });

    const pulse1 = db.createMember(runId, {
      nodeId: rootNode.id,
      pulseKind: "EXPLORE",
      lens: "Contract-First & Low-Coupling",
      externalMemberId: "ext-p1",
      name: "or-c1",
      role: "EXPLORER",
      cliType: "codex",
      nativeSessionId: "sess-1",
      status: "ACTIVE",
      currentWork: "Spiking ring buffer",
    });

    expect(db.getMemberByExternalId(runId, "ext-p1")?.id).toBe(pulse1.id);
    expect(db.getMemberByNativeSessionId(runId, "sess-1")?.id).toBe(pulse1.id);
    expect(db.listMembers(runId, rootNode.id)).toHaveLength(1);

    const prop = db.createProposal(runId, {
      nodeId: rootNode.id,
      memberId: pulse1.id,
      cliType: "codex",
      lens: "Contract-First & Low-Coupling",
      title: "Ring Buffer Store",
      summary: "Zero lock contention",
      couplingScore: 9.4,
      proposedSlices: [
        { title: "Core", prompt: "Build core", allowedPaths: ["src/core/**"] },
      ],
    });
    expect(db.listProposals(runId, rootNode.id)).toHaveLength(1);
    const selected = db.updateProposal(prop.id, { status: "SELECTED", judgeScore: 95 });
    expect(selected.status).toBe("SELECTED");

    const leaf = db.createNode(runId, {
      parentNodeId: rootNode.id,
      kind: "LEAF",
      status: "COMPLETED",
      title: "Core",
      prompt: "Build core",
      depth: 1,
    });
    expect(db.listChildNodes(runId, rootNode.id).map(n => n.id)).toEqual([leaf.id]);

    const ledger = db.createFalsification(runId, {
      nodeId: rootNode.id,
      memberId: pulse1.id,
      source: "OR_REJECTION",
      hypothesis: "Global Mutex",
      evidence: "Latency spikes 4x at N=8",
    });
    expect(db.listFalsifications(runId)).toEqual([ledger]);

    const stats = db.recomputeRunStats(runId);
    expect(stats).toMatchObject({
      totalNodes: 2,
      completedNodes: 1,
      readyNodes: 1,
      activeMemberCount: 1,
      totalMemberCount: 1,
      falsificationCount: 1,
    });

    expect(db.deleteRun(runId)).toBe(true);
    expect(db.getRun(runId)).toBeNull();
    expect(db.listNodes(runId)).toEqual([]);
    expect(db.listProposals(runId)).toEqual([]);
    expect(db.listFalsifications(runId)).toEqual([]);
    expect(db.listMembers(runId)).toEqual([]);
  });

  it("reconciles dead local PIDs on startup without harming live PIDs or pure external runs", () => {
    const deadMember = db.createMember(runId, {
      name: "DeadPulse",
      role: "BUILDER",
      status: "ACTIVE",
      pid: 999991,
    });
    db.recomputeRunStats(runId);

    const liveRun = db.createRun({ title: "LiveLocal", requirement: "Live PID", status: "RUNNING" });
    const liveMember = db.createMember(liveRun.id, {
      name: "Alive",
      role: "BUILDER",
      status: "ACTIVE",
      pid: 424242,
    });
    db.recomputeRunStats(liveRun.id);

    const result = db.reconcileStaleProcesses(pid => pid === 424242);
    expect(result.terminatedMembers.map(m => m.id)).toEqual([deadMember.id]);
    expect(result.failedRuns.map(r => r.id)).toEqual([runId]);
    expect(db.getRun(liveRun.id)?.status).toBe("RUNNING");
    expect(db.getMember(liveMember.id)?.status).toBe("ACTIVE");
  });

  it("settles only interrupted local tournaments with no remaining workers, once", () => {
    const local = (status: "RUNNING" | "AWAITING_HUMAN" | "QUEUED", externalRunId?: string) => {
      const run = db.createRun({ title: "Interrupted", requirement: "Compare", status, externalRunId });
      const node = db.createNode(run.id, { kind: "OR", title: "Explore", prompt: "Compare", status: "RUNNING" });
      db.updateRun(run.id, { rootNodeId: node.id });
      db.createMember(run.id, { name: "Exited", pulseKind: "EXPLORE", nodeId: node.id, status: "TERMINATED" });
      return run.id;
    };
    const orphan = local("RUNNING");
    const active = local("RUNNING");
    db.createMember(active, { name: "Busy", status: "ACTIVE" });
    const untouched = [active, local("AWAITING_HUMAN"), local("QUEUED"), local("RUNNING", "external")];
    const before = untouched.map(id => db.getRun(id));
    expect(db.reconcileStaleProcesses().failedRuns).toMatchObject([{ id: orphan, status: "FAILED", completedAt: expect.any(String) }]);
    expect(db.reconcileStaleProcesses().failedRuns).toEqual([]);
    expect(db.listEvents(orphan)).toMatchObject([{ kind: "run_fail", summary: expect.stringContaining("interrupted") }]);
    expect(untouched.map(id => db.getRun(id))).toEqual(before);
  });
});
