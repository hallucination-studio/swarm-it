import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry, PtySupervisor, SwarmDatabase } from "../../src/index.js";
import { fixture } from "../integration/fixture.js";

describe("Webhook engine, adapters, and PTY regression probes", () => {
  it("accepts JSON null in optional hook payload fields across codex, agy, pi, and generic", async () => {
    const { api } = fixture();
    const res = await api("POST", "/webhooks/ingest", {
      externalRunId: "null-fields-run",
      externalMemberId: "m1",
      member: { name: "Lead", role: "LEAD" },
      cliType: "codex",
      rawPayload: {
        hook_event_name: "SessionStart",
        session_id: "s1",
        transcript_path: null,
        cwd: null,
        model: null,
      },
    });
    const token = res.webhookToken as string;
    const memberId = res.member.id as string;

    await api("POST", "/webhooks/lifecycle/" + memberId, {
      cliType: "codex",
      rawPayload: {
        hook_event_name: "Stop",
        session_id: "s1",
        turn_id: null,
        last_assistant_message: null,
        stop_hook_active: null,
      },
    }, 200, token);

    await api("POST", "/webhooks/lifecycle/" + memberId, {
      cliType: "agy",
      rawPayload: {
        hookEventName: "PreToolUse",
        conversationId: "c1",
        cwd: null,
        toolCall: { id: "t1", name: "read_file", args: null },
      },
    }, 200, token);

    await api("POST", "/webhooks/lifecycle/" + memberId, {
      cliType: "agy",
      rawPayload: {
        hookEventName: "Stop",
        conversationId: "c1",
        terminationReason: null,
        continuationActive: null,
        error: null,
        turnId: null,
      },
    }, 200, token);

    await api("POST", "/webhooks/lifecycle/" + memberId, {
      cliType: "pi",
      rawPayload: {
        hook_event_name: "agent_start",
        sessionId: "p1",
        prompt: null,
        turnId: null,
      },
    }, 200, token);

    await api("POST", "/webhooks/lifecycle/" + memberId, {
      cliType: "generic",
      rawPayload: {
        kind: "post_tool_use",
        toolName: "read_file",
        toolInput: null,
        error: null,
      },
    }, 200, token);
  });

  it("rejects malformed lifecycle webhook payloads and invalid bearer tokens", async () => {
    const { api } = fixture();
    const res = await api("POST", "/webhooks/ingest", {
      externalRunId: "auth-run",
      externalMemberId: "m1",
      member: { name: "Lead", role: "LEAD" },
    });
    const url = "/webhooks/lifecycle/" + res.member.id;
    const token = res.webhookToken as string;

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

  it("preserves cumulative token watermarks even when totalTokens excludes cached tokens or values dip", async () => {
    const { api } = fixture();
    const runId = "cum-edge-run";
    await api("POST", "/webhooks/ingest", {
      externalRunId: runId,
      externalMemberId: "w1",
      member: { name: "Worker", role: "WORKER" },
      usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800, totalTokens: 1200, mode: "cumulative" },
    });
    // Out-of-order / dipping report must not decrease member or run totals
    await api("POST", "/webhooks/ingest", {
      externalRunId: runId,
      externalMemberId: "w1",
      usage: { inputTokens: 900, outputTokens: 250, cacheReadTokens: 700, totalTokens: 1150, mode: "cumulative" },
    });
    const detail = await api("GET", "/runs/" + (await api("GET", "/runs")).runs[0].id);
    expect(detail.run.tokenUsage).toEqual({
      inputTokens: 1000,
      outputTokens: 250,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      totalTokens: 1200,
    });
    expect(detail.members[0].tokenUsage).toEqual(detail.run.tokenUsage);
  });

  it("handles rapid PTY output stress, kill -> TERMINATED, and unexpected exit -> FAILED", async () => {
    const db = new SwarmDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "swarm-pty-stress-"));
    const run = db.createRun({ title: "Stress", requirement: "Stress PTY" });
    const mCrash = db.createMember(run.id, { name: "Crasher", role: "WORKER", cliType: "agy", status: "SPAWNING" }).id;
    const mKill = db.createMember(run.id, { name: "Killer", role: "WORKER", cliType: "agy", status: "SPAWNING" }).id;
    const supervisor = new PtySupervisor({
      db,
      adapters: new AdapterRegistry(),
      getDaemonUrl: () => "http://127.0.0.1:4318",
      getMemberToken: () => "tok",
    });
    try {
      const cfg = { cliType: "agy" as const, binaryPath: "/bin/sh", env: { PS1: "" } };
      supervisor.startRunLead(mCrash, cfg, { cwd });
      supervisor.write(mCrash, "i=0; while [ $i -lt 500 ]; do echo \"line-$i-0123456789abcdef\"; i=$((i+1)); done; exit 9\r");
      await expect.poll(() => db.getMember(mCrash)?.status, { timeout: 5000 }).toBe("FAILED");
      expect(supervisor.getBuffer(mCrash).byteLength).toBeLessThanOrEqual(64 * 1024);
      expect(supervisor.getBuffer(mCrash).getSnapshot()).toContain("line-499-0123456789abcdef");

      supervisor.startRunLead(mKill, cfg, { cwd });
      supervisor.write(mKill, "echo alive\r");
      await expect.poll(() => supervisor.getBuffer(mKill).getSnapshot()).toContain("alive");
      expect(supervisor.kill(mKill).status).toBe("TERMINATED");
      expect(supervisor.isRunning(mKill)).toBe(false);
    } finally {
      supervisor.killAll();
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
