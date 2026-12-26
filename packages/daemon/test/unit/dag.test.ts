import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DagScheduler, MailboxHopLimitError, MailboxService, detectCycle } from "../../src/dag/index.js";
import { SwarmDatabase } from "../../src/db/index.js";

describe("detectCycle", () => {
  it.each([
    ["linear", { a: [], b: ["a"], c: ["b"] }, false],
    ["diamond", { a: [], b: ["a"], c: ["a"], d: ["b", "c"] }, false],
    ["self", { a: ["a"] }, true],
    ["multi-node", { a: [], b: ["c"], c: ["d"], d: ["b"] }, true],
    ["missing", { a: ["b"] }, false],
  ] as const)("checks %s dependencies", (_, graph, expected) => {
    const nodes = Object.entries(graph).map(([id, deps]) => ({ id, dependsOn: [...deps] }));
    expect(detectCycle(nodes)).toBe(expected);
  });
});

describe("DagScheduler and MailboxService", () => {
  let db: SwarmDatabase;
  let scheduler: DagScheduler;
  let mail: MailboxService;
  let teamId: string;
  let profileId: string;
  let memberId: string;
  const input = { title: "A", specMarkdown: "work" };

  beforeEach(() => {
    db = new SwarmDatabase();
    scheduler = new DagScheduler(db);
    mail = new MailboxService(db);
    profileId = db.createProfile({ name: "B", tier: "T2_BUILDER", cliType: "pi", binaryPath: "pi" }).id;
    teamId = db.createTeam({ name: "T", repoPath: "/repo" }).id;
    memberId = db.createMember(teamId, { profileId, name: "B", role: "BUILDER" }).id;
  });
  afterEach(() => db.close());

  it("transitions only new ready tasks once, requiring all dependencies to exist and finish", () => {
    const a = db.createTask(teamId, input);
    const b = db.createTask(teamId, input);
    const c = db.createTask(teamId, { ...input, dependsOn: [a.id, b.id] });
    const d = db.createTask(teamId, { ...input, dependsOn: ["missing"] });
    const ready = () => scheduler.resolveReadyTasks(teamId).map(task => task.id);
    expect(ready()).toEqual([a.id, b.id]);
    expect(ready()).toEqual([]);
    expect(scheduler.resolveReadyTasks(teamId, { includeAlreadyReady: true }).map(task => task.id))
      .toEqual([a.id, b.id]);
    db.updateTask(a.id, { status: "DONE" });
    db.updateTask(b.id, { status: "FAILED" });
    expect(ready()).toEqual([]);
    db.updateTask(b.id, { status: "DONE" });
    expect(ready()).toEqual([c.id]);
    expect(db.getTask(c.id)?.status).toBe("READY");
    expect(db.getTask(d.id)?.status).toBe("PENDING");
  });

  it("assigns ready tasks and resets only the member strike count", () => {
    const task = db.createTask(teamId, { ...input, allowedPaths: ["src/**"] });
    db.updateMember(memberId, { strikeCount: 3, toolErrorCount: 1 });
    scheduler.resolveReadyTasks(teamId);
    expect(scheduler.assignTask(task.id, memberId)).toMatchObject({ assigneeMemberId: memberId, status: "IN_PROGRESS" });
    expect(db.getMember(memberId)).toMatchObject({ strikeCount: 0, toolErrorCount: 1 });
    db.updateTask(task.id, { status: "DONE" });
    expect(() => scheduler.assignTask(task.id, memberId)).toThrow(/DONE/);
  });

  it.each(["role", "tier"])("rejects write tasks for a scout by %s while allowing read-only assignment", kind => {
    if (kind === "role") db.updateMember(memberId, { role: "SCOUT" });
    else db.updateProfile(profileId, { tier: "T3_SCOUT" });
    db.updateMember(memberId, { strikeCount: 2 });
    for (const write of [{ allowedPaths: ["**"] }, { verifyCommand: "test" }]) {
      const task = db.createTask(teamId, { ...input, ...write });
      expect(() => scheduler.assignTask(task.id, memberId)).toThrow(/scout/i);
      expect(db.getMember(memberId)?.strikeCount).toBe(2);
      expect(db.getTask(task.id)?.status).toBe("PENDING");
    }
    const read = db.createTask(teamId, { ...input, verifyCommand: " " });
    expect(scheduler.assignTask(read.id, memberId).status).toBe("IN_PROGRESS");
    expect(db.getMember(memberId)?.strikeCount).toBe(0);
  });

  it("rejects missing or cross-team assignments", () => {
    const otherId = db.createTeam({ name: "other", repoPath: "/other" }).id;
    const task = db.createTask(otherId, input);
    expect(() => scheduler.assignTask(task.id, memberId)).toThrow(/same team/);
    expect(() => scheduler.assignTask("missing", memberId)).toThrow(/task/);
    expect(() => scheduler.assignTask(task.id, "missing")).toThrow(/member/);
  });

  it("limits hops, filters by recipient and marks delivery", () => {
    const request = { toMemberId: memberId, content: "hello" };
    const message = mail.sendMessage(teamId, { ...request, hopCount: 4 });
    const other = db.createMember(teamId, { profileId, name: "B2", role: "BUILDER" });
    expect(mail.sendMessage(teamId, { ...request, toMemberId: other.id }).hopCount).toBe(0);
    for (const hopCount of [5, -1, 0.5]) {
      expect(() => mail.sendMessage(teamId, { ...request, hopCount })).toThrow(MailboxHopLimitError);
    }
    expect(mail.listMessages(teamId)).toHaveLength(2);
    expect(mail.listMessages(teamId, memberId)).toEqual([message]);
    mail.markDelivered(message.id);
    expect(mail.listMessages(teamId, memberId)[0].deliveredAt).toBeTruthy();
  });
});
