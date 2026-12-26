import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SwarmDatabase } from "../../src/db/index.js";

const profileInput = {
  name: "Builder", binaryPath: "/bin/codex", cliType: "codex", tier: "T2_BUILDER",
  args: ["--verbose"], env: { LANG: "en" },
} as const;
const taskInput = { title: "Build", specMarkdown: "**feature**" };

describe("SwarmDatabase", () => {
  let db: SwarmDatabase;
  let teamId: string;
  let profileId: string;
  let memberId: string;
  beforeEach(() => {
    db = new SwarmDatabase();
    profileId = db.createProfile({ ...profileInput, args: [...profileInput.args] }).id;
    teamId = db.createTeam({ name: "Core", repoPath: "/repo" }).id;
    memberId = db.createMember(teamId, { name: "A", profileId, role: "BUILDER" }).id;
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
      const team = disk.createTeam({ name: "Saved", repoPath: "/repo" });
      disk.close();
      disk = new SwarmDatabase(path);
      expect(disk.getTeam(team.id)).toEqual(team);
    } finally {
      disk.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("round-trips JSON, nullable fields, probe details and team membership", () => {
    expect(db.listProfiles()).toMatchObject([{ ...profileInput, probeStatus: "UNPROBED", passRate: 0 }]);
    const report = {
      profileId, status: "VERIFIED" as const, steps: { readOk: true, editOk: true, hookOk: false },
      probedAt: "today", totalDurationMs: 20,
    };
    const profile = db.updateProfile(profileId, { probeDetails: report, probeStatus: report.status, passRate: 0.5 });
    expect(db.getProfile(profileId)).toEqual(profile);
    expect(profile.probeDetails).toEqual(report);
    expect(db.updateProfile(profileId, { probeDetails: undefined }).probeDetails).toBeNull();
    expect(db.listTeams()).toMatchObject([{ id: teamId, baseBranch: "main", status: "CREATED" }]);
    const team = db.updateTeam(teamId, { leadMemberId: memberId, status: "ACTIVE" });
    expect(db.getTeam(teamId)).toEqual(team);
    expect(db.listMembers(teamId)).toMatchObject([{
      maxContinuationTurns: 20, strikeCount: 0, toolErrorCount: 0, continuationCount: 0,
    }]);
    const member = db.updateMember(memberId, {
      lifecycleState: "WORKING", pid: 42, nativeSessionId: "s", lastErrorToolName: "edit",
      toolErrorCount: 2, continuationCount: 1, transcriptPath: "/log", worktreePath: "/tmp/work",
    });
    expect(db.getMember(memberId)).toEqual(member);
    expect(() => db.updateMember(memberId, { strikeCount: -1 })).toThrow();
    expect(() => db.deleteProfile(profileId)).toThrow(/foreign key/i);
    expect(db.deleteMember(memberId)).toBe(true);
    expect(db.getMember(memberId)).toBeNull();
    expect(db.getTeam(teamId)?.leadMemberId).toBeNull();
    expect(db.deleteProfile(profileId)).toBe(true);
    expect(db.deleteTeam(teamId)).toBe(true);
    expect(db.getTeam(teamId)).toBeNull();
    expect(db.getProfile(profileId)).toBeNull();
  });

  it("validates task DTOs, assignee membership and cascade deletion", () => {
    const task = db.createTask(teamId, { ...taskInput, allowedPaths: ["src/**"], dependsOn: ["other"] });
    expect(db.getTask(task.id)).toEqual(task);
    expect(task).toMatchObject({ status: "PENDING", assigneeMemberId: null });
    const team = db.createTeam({ name: "Other", repoPath: "/repo" });
    const other = db.createMember(team.id, { name: "B", profileId, role: "SCOUT" });
    expect(() => db.updateTask(task.id, { assigneeMemberId: other.id })).toThrow();
    expect(db.getTask(task.id)).toEqual(task);
    const update = db.updateTask(task.id, { assigneeMemberId: memberId, resultSummary: "works", status: "DONE" });
    expect(db.listTasks(teamId)).toEqual([update]);
    expect(db.listTasks(team.id)).toEqual([]);
    expect(db.deleteTask(task.id)).toBe(true);
    expect(db.getTask(task.id)).toBeNull();
    expect(() => db.createTask(teamId, { ...taskInput, title: "" })).toThrow();
    db.deleteTeam(teamId);
    expect(db.listMembers(teamId)).toEqual([]);
  });

  it("validates and delivers mailbox messages and enforces both hop bounds in SQLite", () => {
    const request = { toMemberId: memberId, content: "check" };
    const msg = db.createMailboxMessage(teamId, { ...request, hopCount: 4 });
    expect(db.listMailboxMessages(teamId, memberId)).toEqual([msg]);
    expect(db.listMailboxMessages(teamId, "other")).toEqual([]);
    for (const hopCount of [-1, 5, 1.5]) {
      expect(() => db.createMailboxMessage(teamId, { ...request, hopCount })).toThrow();
      expect(() => db.db.prepare("UPDATE mailbox_messages SET hop_count = ?").run(hopCount)).toThrow();
    }
    expect(db.markMailboxMessageDelivered(msg.id).deliveredAt).toBeTruthy();
    expect(db.listMailboxMessages(teamId)[0]).toMatchObject({ deliveredAt: expect.any(String), hopCount: 4 });
  });

  function activeTask() {
    const task = db.createTask(teamId, { ...taskInput, assigneeMemberId: memberId });
    return db.updateTask(task.id, { status: "IN_PROGRESS" }).id;
  }

  it("aggregates independent task and lifecycle metrics with all assignments as denominator", () => {
    expect(db.getProfileScorecard(profileId)).toMatchObject({ firstPassRate: 0, avgDurationMs: 0 });
    db.updateTask(activeTask(), { status: "DONE" });
    const blocked = activeTask();
    const input = {
      teamId, memberId, eventKind: "stop", stateBefore: "WORKING", stateAfter: "VERIFYING_STOP",
      decisionAction: "block", boundaryViolation: true, durationMs: 10,
    } as const;
    const event = db.recordLifecycleEvent(input);
    expect(event).toMatchObject(input);
    db.updateTask(blocked, { status: "DONE" });
    const escalated = activeTask();
    db.recordLifecycleEvent({ ...input, stateAfter: "ESCALATED", durationMs: 25, boundaryViolation: false });
    db.updateTask(escalated, { status: "ESCALATED" });
    db.recordLifecycleEvent({ ...input, decisionAction: "allow", durationMs: null, boundaryViolation: false });
    expect(db.listLifecycleEvents(teamId)[0]).toEqual(event);
    expect(db.listLifecycleEvents(teamId, memberId)).toHaveLength(3);
    expect(db.listLifecycleEvents(teamId, "other")).toEqual([]);
    expect(db.getProfileScorecard(profileId)).toEqual({
      profileId, totalTasks: 3, completedTasks: 2, firstPassCount: 1, firstPassRate: 1 / 3,
      boundaryViolations: 1, escalationCount: 1, avgDurationMs: 17.5,
    });
    expect(db.getProfileScorecard("unrelated")).toMatchObject({ totalTasks: 0, escalationCount: 0 });
  });

  it.each(["manual", "continue", "escalation", "member strike"])("remembers a %s strike", cause => {
    const id = activeTask();
    if (cause === "manual") db.markTaskStrike(id);
    else if (cause === "member strike") db.updateMember(memberId, { strikeCount: 1 });
    else db.recordLifecycleEvent({
      teamId, memberId, eventKind: "stop", stateBefore: "WORKING",
      decisionAction: cause === "continue" ? "continue" : "allow",
      stateAfter: cause === "escalation" ? "ESCALATED" : "WORKING",
    });
    db.updateTask(id, { status: "DONE" });
    expect(db.getProfileScorecard(profileId)).toMatchObject({ firstPassCount: 0, completedTasks: 1 });
  });
});
