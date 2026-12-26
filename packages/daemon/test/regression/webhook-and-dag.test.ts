import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fixture } from "../integration/fixture.js";

describe("Webhook engine, adapters, and state machine edge cases", () => {
  it("handles concurrent Stop and PreToolUse requests safely without racing verification", async () => {
    const { daemon, setup, cwd } = fixture();
    const { member, hook, assign } = await setup("codex");
    const task = await assign({ verifyCommand: "while ! test -f gate; do sleep 0.02; done" });

    await hook("SessionStart", { session_id: "s1" });
    await hook("UserPromptSubmit");

    const stop1 = hook("Stop", { last_assistant_message: "done" });
    try {
      await expect.poll(() => daemon.db.getMember(member.id)?.lifecycleState).toBe("VERIFYING_STOP");
      const [stop2, preToolAllowed, preToolBlocked] = await Promise.all([
        hook("Stop", { last_assistant_message: "dup" }),
        hook("PreToolUse", { tool_name: "read_file", tool_input: { path: "base" } }),
        hook("PreToolUse", { tool_name: "write_file", tool_input: { path: "../escape" } }),
      ]);
      expect(stop2).toEqual({ action: "allow" });
      expect(preToolAllowed).toEqual({ action: "allow" });
      expect(preToolBlocked).toMatchObject({ action: "deny" });
      expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("VERIFYING_STOP");
    } finally {
      writeFileSync(join(cwd, "gate"), "ok");
      expect(await stop1).toEqual({ action: "allow" });
    }
    expect(daemon.db.getTask(task.id)?.status).toBe("DONE");
    expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("IDLE");
  });

  it("rejects malformed payloads and invalid bearer tokens", async () => {
    const { api, setup } = fixture();
    const { url, token } = await setup("codex");

    await api("POST", url, {}, 401);
    await api("POST", url, {}, 401, "Bearer ");
    await api("POST", url, {}, 401, token + "x");
    await api("POST", url, { cliType: "claude-code", rawPayload: {} }, 400, token);
    await api("POST", url, { cliType: "codex" }, 400, token);
    await api("POST", url, { cliType: "codex", rawPayload: { hook_event_name: "PreToolUse" } }, 400, token);
    await api("POST", url, {
      cliType: "agy",
      rawPayload: { hookEventName: "PreToolUse", toolCall: { name: "bash", args: [] } },
    }, 400, token);
  });

  it("handles Codex review_only=true PreToolUse followed by Stop verification", async () => {
    const { daemon, setup, cwd } = fixture();
    const { member, hook, assign } = await setup("codex");
    const task = await assign({ allowedPaths: ["src/**"], verifyCommand: "test -f src/ok" });
    await hook("SessionStart");
    await hook("PreToolUse", { tool_name: "read_file", tool_input: { path: "src/ok" }, review_only: true });
    expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("WORKING");
    // Even with review_only=true, out-of-bounds write must still be denied
    expect(await hook("PreToolUse", {
      tool_name: "write_file",
      tool_input: { path: "outside.txt" },
      review_only: true,
    })).toMatchObject({ action: "deny" });
    await hook("PreToolUse", { tool_name: "write_file", tool_input: { path: "src/ok" }, review_only: true });
    expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("WORKING");
    writeFileSync(join(cwd, "src_dummy"), ""); // unrelated
    expect((await hook("Stop")).action).toBe("continue");
    expect(daemon.db.getTask(task.id)?.status).toBe("IN_PROGRESS");
  });

  it("handles AGY PreInvocation invocationNum > 0 and terminationReason=USER_CANCELED", async () => {
    const { daemon, setup } = fixture();
    const { team, member, hook, assign } = await setup("agy");
    const task = await assign({ verifyCommand: "exit 1" });

    expect(await hook("PreInvocation", { invocationNum: 1 })).toEqual({ action: "allow" });
    expect(await hook("PreInvocation", { invocationNum: 5 })).toEqual({ action: "allow" });
    expect(daemon.db.listLifecycleEvents(team.id)).toHaveLength(0);

    await hook("PreInvocation", { invocationNum: 0 });
    expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("WORKING");

    expect(await hook("Stop", { terminationReason: "USER_CANCELED" })).toEqual({ action: "allow" });
    expect(daemon.db.getMember(member.id)).toMatchObject({
      lifecycleState: "IDLE",
      strikeCount: 0,
      lastError: "USER_CANCELED",
    });
    expect(daemon.db.getTask(task.id)?.status).toBe("IN_PROGRESS");
  });

  it("checks maxContinuationTurns exact boundary without off-by-one", async () => {
    const { daemon, setup } = fixture();
    const { member, hook, assign } = await setup("codex");
    daemon.db.updateMember(member.id, { maxContinuationTurns: 2 });
    const task = await assign({ verifyCommand: "exit 1" });

    // Turn 1 (continuationCount 0 -> 1, strike 1)
    expect((await hook("Stop")).action).toBe("continue");
    expect(daemon.db.getMember(member.id)).toMatchObject({ continuationCount: 1, strikeCount: 1, lifecycleState: "WORKING" });
    // Turn 2 (strike 2 -> escalates before hitting continuationCount 2)
    expect((await hook("Stop")).action).toBe("allow");
    expect(daemon.db.getMember(member.id)).toMatchObject({ strikeCount: 2, lifecycleState: "ESCALATED" });
    expect(daemon.db.getTask(task.id)?.status).toBe("ESCALATED");

    // With mailbox messages, maxContinuationTurns=2 allows exactly 2 continuations and stops on 3rd
    const { member: m2, hook: hook2, prefix } = await setup("codex");
    daemon.db.updateMember(m2.id, { maxContinuationTurns: 2 });
    const { api } = fixture();
    await daemon.db.createMailboxMessage(daemon.db.getMember(m2.id)!.teamId, { toMemberId: m2.id, content: "m1" });
    await daemon.db.createMailboxMessage(daemon.db.getMember(m2.id)!.teamId, { toMemberId: m2.id, content: "m2" });
    await daemon.db.createMailboxMessage(daemon.db.getMember(m2.id)!.teamId, { toMemberId: m2.id, content: "m3" });
    expect(await hook2("Stop")).toMatchObject({ action: "continue", injectMessage: "m1" });
    expect(await hook2("Stop")).toMatchObject({ action: "continue", injectMessage: "m2" });
    expect(await hook2("Stop")).toEqual({ action: "allow" });
    expect(daemon.db.getMember(m2.id)).toMatchObject({ continuationCount: 2, lifecycleState: "IDLE" });
    void api;
    void prefix;
  });

  it("supports 2-Strike Escalation -> T1 Handoff with worktree preservation -> re-escalation", async () => {
    const { daemon, api, setup } = fixture({}, true);
    const { member, endpoint, hook, assign, prefix } = await setup("codex");
    const lead1Profile = await api("POST", "/profiles", {
      name: "Lead1", tier: "T1_LEAD", binaryPath: "/bin/sh", cliType: "codex",
    }, 201);
    const lead2Profile = await api("POST", "/profiles", {
      name: "Lead2", tier: "T1_LEAD", binaryPath: "/bin/sh", cliType: "codex",
    }, 201);
    const task = await assign({ verifyCommand: "test -f solved" });

    writeFileSync(join(member.worktreePath, "wip.txt"), "worker wip");
    expect((await hook("Stop")).action).toBe("continue");
    expect((await hook("Stop")).action).toBe("allow");
    expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("ESCALATED");

    const handoff1 = await api("POST", endpoint + "/handoff", {
      targetProfileId: lead1Profile.id,
      taskId: task.id,
    });
    const lead1 = handoff1.leadMember;
    expect(lead1.worktreePath).toBe(member.worktreePath);
    expect(lead1.branchName).toBe(member.branchName);
    expect(readFileSync(join(lead1.worktreePath, "wip.txt"), "utf8")).toBe("worker wip");

    // Re-escalation on lead1
    const lead1Token = daemon.webhookEngine.getToken(lead1.id)!;
    const lead1Hook = (name: string) => api("POST", "/webhooks/lifecycle/" + lead1.id, {
      cliType: "codex", rawPayload: { hook_event_name: name },
    }, 200, lead1Token);
    expect((await lead1Hook("Stop")).action).toBe("continue");
    expect((await lead1Hook("Stop")).action).toBe("allow");
    expect(daemon.db.getMember(lead1.id)?.lifecycleState).toBe("ESCALATED");
    expect(daemon.db.getTask(task.id)?.status).toBe("ESCALATED");

    // Second handoff to lead2 preserves the same worktree/branch
    const handoff2 = await api("POST", `/members/${lead1.id}/handoff`, {
      targetProfileId: lead2Profile.id,
      taskId: task.id,
    });
    expect(handoff2.leadMember.worktreePath).toBe(member.worktreePath);
    expect(handoff2.leadMember.branchName).toBe(member.branchName);
    expect(existsSync(join(handoff2.leadMember.worktreePath, "wip.txt"))).toBe(true);
    void prefix;
  });

  it("distinguishes 3 consecutive same-tool errors vs alternating tool errors", async () => {
    const { daemon, setup } = fixture();
    const { member, hook, assign } = await setup("codex");
    await assign();
    await hook("UserPromptSubmit");

    await hook("PostToolUse", { tool_name: "bash", error: "err1" });
    await hook("PostToolUse", { tool_name: "bash", error: "err2" });
    await hook("PostToolUse", { tool_name: "read_file", error: "err1" });
    await hook("PostToolUse", { tool_name: "bash", error: "err1" });
    await hook("PostToolUse", { tool_name: "read_file", error: "err1" });
    expect(daemon.db.getMember(member.id)).toMatchObject({
      lifecycleState: "WORKING",
      toolErrorCount: 1,
      lastErrorToolName: "read_file",
    });

    await hook("PostToolUse", { tool_name: "read_file", error: "err2" });
    await hook("PostToolUse", { tool_name: "read_file", error: "err3" });
    expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("ESCALATED");
  });

  describe("reproduced webhook/adapter/handoff bugs", () => {
    it("BUG: adapters reject JSON null in optional hook payload fields with HTTP 400", async () => {
      const { setup } = fixture();
      const { hook: codexHook } = await setup("codex");
      const { hook: agyHook } = await setup("agy");

      await expect(codexHook("SessionStart", {
        session_id: "s1",
        transcript_path: null,
        cwd: null,
        model: null,
      })).resolves.toEqual({ action: "allow" });

      await expect(codexHook("Stop", {
        session_id: "s1",
        turn_id: null,
        last_assistant_message: null,
        stop_hook_active: null,
      })).resolves.toEqual({ action: "allow" });

      await expect(agyHook("PreToolUse", {
        conversationId: "c1",
        cwd: null,
        toolCall: { id: "t1", name: "read_file", args: null },
      })).resolves.toEqual({ action: "allow" });

      await expect(agyHook("Stop", {
        conversationId: "c1",
        terminationReason: null,
        continuationActive: null,
        error: null,
        turnId: null,
      })).resolves.toEqual({ action: "allow" });
    });

    it("BUG: PATCH /api/tasks/:id bypasses Scout write-task assignment restriction", async () => {
      const { api, setup } = fixture();
      const { member: scout, create } = await setup("codex", "SCOUT");
      const writeTask = await create({ allowedPaths: ["src/**"], verifyCommand: "npm test" });

      // POST /assign properly rejects with 400
      await api("POST", `/tasks/${writeTask.id}/assign`, { memberId: scout.id }, 400);

      // PATCH /tasks/:id should also reject assigning a write task to a SCOUT!
      await api("PATCH", `/tasks/${writeTask.id}`, {
        assigneeMemberId: scout.id,
        status: "IN_PROGRESS",
      }, 400);
    });

    it("BUG: handoff leaves stale worktreePath/branchName on escalatedMember causing 500 on /diff after cleanup", async () => {
      const { api, setup } = fixture({}, true);
      const { member, endpoint, hook, assign } = await setup("codex");
      const leadProfile = await api("POST", "/profiles", {
        name: "Lead", tier: "T1_LEAD", binaryPath: "/bin/sh", cliType: "codex",
      }, 201);
      await assign({ verifyCommand: "exit 1" });
      await hook("Stop");
      await hook("Stop");

      const handoff = await api("POST", endpoint + "/handoff", { targetProfileId: leadProfile.id });
      writeFileSync(join(handoff.leadMember.worktreePath, "base"), "fixed");
      await api("POST", `/members/${handoff.leadMember.id}/merge`, { cleanup: true });

      // escalatedMember should have its worktreePath cleared when handed off (or return 400, not 500!)
      await api("GET", endpoint + "/diff", undefined, 400);
    });

    it("BUG: PreToolUse on ESCALATED or TERMINATED member returns allow instead of denying", async () => {
      const { api, setup } = fixture({}, true);
      const { member, endpoint, hook, assign } = await setup("codex");
      await assign({ allowedPaths: ["src/**"], verifyCommand: "exit 1" });
      await hook("Stop");
      await hook("Stop"); // member is now ESCALATED, task is ESCALATED

      // Late PreToolUse write outside the escalated task's allowedPaths must NOT be allowed
      const decision = await hook("PreToolUse", {
        tool_name: "write_file",
        tool_input: { path: "outside.txt" },
      });
      expect(["deny", "block"]).toContain(decision.action);

      await api("POST", endpoint + "/kill");
      const afterKill = await hook("PreToolUse", {
        tool_name: "write_file",
        tool_input: { path: "src/ok.ts" },
      });
      expect(["deny", "block"]).toContain(afterKill.action);
    });
  });
});
