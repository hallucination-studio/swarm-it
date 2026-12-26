import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture } from "./fixture.js";

it("verifies a stop, records first-pass completion, and releases the next DAG task", async () => {
  const { daemon, api, cwd, setup, connect } = fixture();
  const { events, send, flush } = await connect();
  send({ type: "subscribe" });
  await flush();
  const { profile, hook, assign, create, member } = await setup();
  const task = await assign({ verifyCommand: "test -f marker" });
  const dependent = await create({ dependsOn: [task.id] });
  expect(dependent.status).toBe("PENDING");
  writeFileSync(join(cwd, "marker"), "pass");
  await hook("SessionStart", { session_id: "s1" });
  await hook("UserPromptSubmit");
  expect(await hook("Stop", { last_assistant_message: "finished" })).toEqual({ action: "allow" });
  expect(daemon.db.getTask(task.id)).toMatchObject({ status: "DONE", resultSummary: "finished" });
  expect(daemon.db.getTask(dependent.id)?.status).toBe("READY");
  expect(daemon.db.getMember(member.id)).toMatchObject({ lifecycleState: "IDLE", strikeCount: 0 });
  expect((await api("GET", "/profiles/" + profile.id + "/scorecard")).firstPassRate).toBe(1);
  await flush();
  expect(events.flatMap(e => e.type === "member.state_changed" ? [e.nextState] : []))
    .toEqual(["SPAWNING", "READY", "WORKING", "VERIFYING_STOP", "IDLE"]);
  expect(events.filter(e => e.type === "task.updated").slice(-2)).toMatchObject([
    { task: { id: task.id, status: "DONE" } }, { task: { id: dependent.id, status: "READY" } },
  ]);
});

it("escalates the second failed stop and hands off the running worker's Git branch to a T1 lead", async () => {
  const { daemon, api, setup } = fixture({}, true);
  const { member, endpoint, hook, assign } = await setup("agy");
  const task = await assign({ verifyCommand: "echo check-failed >&2; exit 1" });
  const profile = await api("POST", "/profiles", {
    name: "Lead", tier: "T1_LEAD", binaryPath: "/bin/sh", cliType: "agy",
  }, 201);
  await api("POST", endpoint + "/start");
  writeFileSync(join(member.worktreePath, "base"), "in progress");
  await hook("PreInvocation", { invocationNum: 0 });
  const first = await hook("Stop", { terminationReason: "NO_TOOL_CALL" });
  expect(first).toMatchObject({ action: "continue", reason: expect.stringContaining("check-failed"), injectMessage: first.reason });
  expect(daemon.db.getMember(member.id)).toMatchObject({ strikeCount: 1, continuationCount: 1, lifecycleState: "WORKING" });
  expect(await hook("Stop")).toEqual({ action: "allow" });
  expect(daemon.db.getMember(member.id)).toMatchObject({ strikeCount: 2, lifecycleState: "ESCALATED" });
  expect(daemon.db.getTask(task.id)?.status).toBe("ESCALATED");
  const handoff = await api("POST", endpoint + "/handoff", { taskId: task.id });
  expect(handoff.escalatedMember).toMatchObject({ id: member.id, pid: null, lifecycleState: "TERMINATED" });
  expect(daemon.ptySupervisor.isRunning(member.id)).toBe(false);
  expect(handoff.leadMember).toMatchObject({
    profileId: profile.id, role: "LEAD", worktreePath: member.worktreePath, branchName: member.branchName,
    strikeCount: 0, continuationCount: 0, toolErrorCount: 0, lastError: null, lastErrorToolName: null,
  });
  expect(handoff.task).toMatchObject({ id: task.id, status: "IN_PROGRESS", assigneeMemberId: handoff.leadMember.id });
  expect(readFileSync(join(handoff.leadMember.worktreePath, "base"), "utf8")).toBe("in progress");
});

it("bounds verification time and prevents further continuation when the turn budget is spent", async () => {
  const { daemon, setup } = fixture({ verifyCommandTimeoutMs: 50 });
  const { member, hook, assign } = await setup();
  daemon.db.updateMember(member.id, { maxContinuationTurns: 1 });
  const task = await assign({ verifyCommand: "sleep 10" });
  expect(await hook("Stop")).toMatchObject({ action: "continue", reason: expect.stringMatching(/timeout/i) });
  expect(await hook("Stop")).toEqual({ action: "allow" });
  expect(daemon.db.getMember(member.id)).toMatchObject({ lifecycleState: "ESCALATED", strikeCount: 1 });
  expect(daemon.db.getTask(task.id)?.status).toBe("ESCALATED");
});

it("ignores repeated AGY invocations and bypasses the gate on cancellation", async () => {
  const { daemon, setup } = fixture();
  const { team, member, hook, assign } = await setup("agy");
  const task = await assign({ verifyCommand: "exit 1" });
  expect(await hook("PreInvocation", { invocationNum: 1 })).toEqual({ action: "allow" });
  expect(await hook("Unknown")).toEqual({ action: "allow" });
  expect(daemon.db.listLifecycleEvents(team.id)).toHaveLength(0);
  await hook("PreInvocation", { invocationNum: 0 });
  expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("WORKING");
  expect(await hook("Stop", { terminationReason: "USER_CANCELED" })).toEqual({ action: "allow" });
  expect(daemon.db.getMember(member.id)).toMatchObject({ lifecycleState: "IDLE", lastError: "USER_CANCELED", strikeCount: 0 });
  expect(daemon.db.getTask(task.id)?.status).toBe("IN_PROGRESS");
});

it("resets tool failures on success or a tool change and emits escalation on the third consecutive failure", async () => {
  const { daemon, setup, connect, api } = fixture();
  const { events, send, flush } = await connect();
  const { team, member, hook, assign, endpoint, prefix, profile } = await setup();
  send({ type: "subscribe", teamId: team.id });
  await flush();
  const task = await assign();
  await hook("UserPromptSubmit");
  const post = (tool_name: string, error?: string) => hook("PostToolUse", { tool_name, error });
  await post("read", "missing");
  await post("read", "missing");
  await post("edit", "bad");
  expect(daemon.db.getMember(member.id)).toMatchObject({ toolErrorCount: 1, lastErrorToolName: "edit" });
  await post("edit");
  expect(daemon.db.getMember(member.id)).toMatchObject({ toolErrorCount: 0, lastErrorToolName: null });
  for (let i = 0; i < 3; i++) await post("edit", "bad");
  expect(daemon.db.getMember(member.id)).toMatchObject({ toolErrorCount: 3, lifecycleState: "ESCALATED" });
  expect(daemon.db.getTask(task.id)?.status).toBe("ESCALATED");
  await flush();
  expect(events).toContainEqual(expect.objectContaining({ type: "member.escalated", taskId: task.id, memberId: member.id }));
  const target = await api("POST", prefix + "/members", { name: "Lead", role: "LEAD", profileId: profile.id }, 201);
  daemon.db.updateMember(target.id, { strikeCount: 2, toolErrorCount: 2, lastError: "old" });
  expect(await api("POST", endpoint + "/handoff", { targetMemberId: target.id })).toMatchObject({
    leadMember: { id: target.id, strikeCount: 0, toolErrorCount: 0, lastError: null },
    task: { assigneeMemberId: target.id, status: "IN_PROGRESS" },
  });
});

it("delivers mail once on stop, enforces four hops and idles without a task at the budget limit", async () => {
  const { api, setup, daemon } = fixture();
  const { member, hook, prefix } = await setup();
  const path = prefix + "/mailbox";
  const message = { content: "Please review", toMemberId: member.id };
  await api("POST", path, { ...message, hopCount: 5 }, 400);
  await api("POST", path, { ...message, hopCount: 4 }, 201);
  expect(await hook("Stop")).toEqual({ action: "continue", reason: message.content, injectMessage: message.content });
  expect(await api("GET", path)).toMatchObject([{ deliveredAt: expect.any(String), hopCount: 4 }]);
  expect(daemon.db.getMember(member.id)).toMatchObject({ continuationCount: 1, lifecycleState: "WORKING" });
  expect(await hook("Stop")).toEqual({ action: "allow" });
  daemon.db.updateMember(member.id, { maxContinuationTurns: 1 });
  await api("POST", path, message, 201);
  await hook("UserPromptSubmit");
  expect(await hook("Stop")).toEqual({ action: "allow" });
  expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("IDLE");
  expect((await api("GET", path))[1].deliveredAt).toBeNull();
});

it("guards tool calls, records denials and catches out-of-bounds shell edits at stop", async () => {
  const { api, setup, daemon } = fixture({}, true);
  const { profile, member, prefix, hook, assign } = await setup();
  await assign({ allowedPaths: ["src/**"] });
  await hook("SessionStart");
  const tool = { tool_name: "write_file", tool_input: { path: "src/file" } };
  await hook("PreToolUse", { ...tool, review_only: true });
  expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("WORKING");
  await hook("PreToolUse", tool);
  expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("TOOL_ACTIVE");
  await hook("PostToolUse", tool);
  expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("WORKING");
  expect(await hook("PreToolUse", { ...tool, tool_input: { path: "base" } })).toMatchObject({ action: "deny" });
  expect((await api("GET", prefix + "/events")).at(-1)).toMatchObject({ boundaryViolation: true, decisionAction: "deny" });
  expect((await api("GET", "/profiles/" + profile.id + "/scorecard")).boundaryViolations).toBe(1);
  writeFileSync(join(member.worktreePath, "outside"), "shell edit");
  expect(await hook("Stop")).toMatchObject({ action: "continue", injectMessage: expect.stringContaining("outside") });
  await hook("Interrupt");
  expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("IDLE");
});

it("serves Git diff, merge with cleanup, and explicit worktree cleanup", async () => {
  const { api, cwd, setup, daemon } = fixture({}, true);
  const { member, endpoint, profile, prefix } = await setup();
  writeFileSync(join(member.worktreePath, "base"), "after");
  expect(await api("GET", endpoint + "/diff")).toMatchObject({ memberId: member.id, unifiedDiff: expect.stringContaining("+after") });
  expect(await api("POST", endpoint + "/merge", { cleanup: true })).toMatchObject({ merged: true });
  expect(readFileSync(join(cwd, "base"), "utf8")).toBe("after");
  expect(daemon.db.getMember(member.id)).toMatchObject({ worktreePath: null, branchName: null });
  const extra = await api("POST", prefix + "/members", { profileId: profile.id, name: "Other", role: "SCOUT" }, 201);
  await api("DELETE", "/members/" + extra.id + "/worktree", undefined, 204);
  expect(existsSync(extra.worktreePath)).toBe(false);
  expect(daemon.db.getMember(extra.id)).toMatchObject({ worktreePath: null, branchName: null });
});

it("does not complete a task when the member is interrupted during verification", async () => {
  const { setup, daemon, cwd } = fixture();
  const { member, hook, assign } = await setup();
  const task = await assign({ verifyCommand: "while ! test -f release; do sleep 0.02; done" });
  const pending = hook("Stop");
  try {
    await expect.poll(() => daemon.db.getMember(member.id)?.lifecycleState).toBe("VERIFYING_STOP");
    await hook("Interrupt");
    expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("IDLE");
  } finally {
    writeFileSync(join(cwd, "release"), "");
    await pending;
  }
  expect(daemon.db.getTask(task.id)?.status).toBe("IN_PROGRESS");
});

it("preserves the first-pass miss after a successful retry and a mailbox continuation", async () => {
  const { setup, daemon, cwd, api } = fixture();
  const { member, hook, assign, prefix, profile } = await setup();
  const task = await assign({ verifyCommand: "test -f fixed" });
  expect((await hook("Stop")).action).toBe("continue");
  await api("POST", prefix + "/mailbox", { content: "next", toMemberId: member.id }, 201);
  writeFileSync(join(cwd, "fixed"), "");
  expect(await hook("Stop")).toMatchObject({ action: "continue", injectMessage: "next" });
  expect(daemon.db.getTask(task.id)?.status).toBe("DONE");
  expect(daemon.db.getMember(member.id)).toMatchObject({ strikeCount: 0, continuationCount: 2, lifecycleState: "WORKING" });
  expect(daemon.db.getProfileScorecard(profile.id)).toMatchObject({ firstPassRate: 0, completedTasks: 1 });
});
