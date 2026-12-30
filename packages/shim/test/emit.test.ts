import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { buildEmitPayload, runEmitCli } from "../src/index.js";

function makeIngestResponse() {
  const now = "2026-12-26T00:00:00.000Z";
  return {
    ok: true as const,
    run: {
      id: "run-1",
      externalRunId: "ext-run-1",
      title: "Emit test",
      requirement: "Emit test",
      repoPath: null,
      baseBranch: "main",
      cliType: "generic" as const,
      status: "RUNNING" as const,
      progressPct: 60,
      totalWorkItems: 0,
      completedWorkItems: 0,
      activeMemberCount: 1,
      totalMemberCount: 1,
      peakConcurrentMembers: 1,
      tokenUsage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        totalTokens: 180,
      },
      createdAt: now,
      updatedAt: now,
    },
    member: null,
    webhookToken: null,
    decision: { action: "allow" as const },
  };
}

describe("buildEmitPayload", () => {
  it("builds a validated WebhookIngestRequest with all telemetry flags", () => {
    const built = buildEmitPayload(
      [
        "--daemon",
        "http://127.0.0.1:4320///",
        "--external-run-id",
        "ext-run-1",
        "--external-member-id",
        "worker-1",
        "--parent",
        "lead",
        "--role",
        "worker",
        "--event",
        "member_update",
        "--status",
        "tool_active",
        "--work",
        "Editing daemon app.ts",
        "--progress",
        "65",
        "--input-tokens",
        "100",
        "--output-tokens",
        "50",
        "--cache-read-tokens",
        "20",
        "--cache-write-tokens",
        "10",
        "--total-tokens",
        "180",
        "--usage-mode",
        "cumulative",
      ],
      {},
    );

    expect(built.help).toBe(false);
    expect(built.daemonUrl).toBe("http://127.0.0.1:4320");
    expect(built.payload).toEqual({
      externalRunId: "ext-run-1",
      externalMemberId: "worker-1",
      parentExternalMemberId: "lead",
      run: { progressPct: 65 },
      member: {
        role: "WORKER",
        status: "TOOL_ACTIVE",
        currentWork: "Editing daemon app.ts",
      },
      event: {
        kind: "member_update",
        summary: "Editing daemon app.ts",
      },
      progress: { progressPct: 65 },
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        totalTokens: 180,
        mode: "cumulative",
      },
    });
  });

  it("supports --run-id, --member, and run-level --status", () => {
    const memberUpdate = buildEmitPayload([
      "--run-id",
      "run-9",
      "--member",
      "mem-1",
      "--status",
      "COMPLETED",
      "--event",
      "stop",
    ]);
    expect(memberUpdate.payload).toEqual({
      runId: "run-9",
      memberId: "mem-1",
      member: { status: "COMPLETED" },
      event: { kind: "stop" },
    });

    const runComplete = buildEmitPayload([
      "--run-id",
      "run-9",
      "--event",
      "run_complete",
      "--status",
      "COMPLETED",
      "--progress",
      "100",
    ]);
    expect(runComplete.payload).toEqual({
      runId: "run-9",
      run: { status: "COMPLETED", progressPct: 100 },
      event: { kind: "run_complete" },
      progress: { progressPct: 100 },
    });
  });

  it("rejects invalid integers, progress, role, or usage-mode", () => {
    expect(() => buildEmitPayload(["--run-id", "r", "--input-tokens=-1"])).toThrow(/Invalid integer/);
    expect(() => buildEmitPayload(["--run-id", "r", "--input-tokens", "-1"])).toThrow();
    expect(() => buildEmitPayload(["--run-id", "r", "--output-tokens", "abc"])).toThrow(/Invalid integer/);
    expect(() => buildEmitPayload(["--run-id", "r", "--progress", "150"])).toThrow();
    expect(() => buildEmitPayload(["--run-id", "r", "--role", "ADMIN"])).toThrow();
    expect(() => buildEmitPayload(["--run-id", "r", "--usage-mode", "avg"])).toThrow();
    expect(() => buildEmitPayload([], {})).toThrow(/No telemetry options/);
  });

  it("applies --cli only to member.cliType on member-scoped events and only to run.cliType on run-scoped events", () => {
    const memberScoped = buildEmitPayload([
      "--run-id",
      "run-1",
      "--external-member-id",
      "sub-pi",
      "--cli",
      "pi",
      "--progress",
      "40",
    ]);
    expect(memberScoped.payload).toEqual({
      runId: "run-1",
      externalMemberId: "sub-pi",
      run: { progressPct: 40 },
      member: { cliType: "pi" },
      progress: { progressPct: 40 },
    });

    const namedMemberScoped = buildEmitPayload([
      "--run-id",
      "run-1",
      "--name",
      "Scout",
      "--cli",
      "agy",
    ]);
    expect(namedMemberScoped.payload).toEqual({
      runId: "run-1",
      member: { name: "Scout", cliType: "agy" },
    });

    const memberIdScoped = buildEmitPayload([
      "--run-id",
      "run-1",
      "--member",
      "mem-1",
      "--cli",
      "codex",
    ]);
    expect(memberIdScoped.payload).toEqual({
      runId: "run-1",
      memberId: "mem-1",
      member: { cliType: "codex" },
    });

    const runScoped = buildEmitPayload([
      "--run-id",
      "run-1",
      "--event",
      "run_start",
      "--cli",
      "codex",
    ]);
    expect(runScoped.payload).toEqual({
      runId: "run-1",
      run: { cliType: "codex" },
      event: { kind: "run_start" },
      cliType: "codex",
    });
  });
});

describe("runEmitCli", () => {
  it("posts validated payload to /api/webhooks/ingest and prints response JSON", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(makeIngestResponse()));
    const stdout = new PassThrough();
    const stderr = new PassThrough();

    const code = await runEmitCli({
      args: [
        "--daemon",
        "http://127.0.0.1:4318",
        "--run-id",
        "run-1",
        "--external-member-id",
        "scout-1",
        "--role",
        "SCOUT",
        "--event",
        "token_usage",
        "--input-tokens",
        "120",
        "--output-tokens",
        "30",
        "--usage-mode",
        "delta",
      ],
      env: { SWARM_TOKEN: "ingest-tok" },
      stdout,
      stderr,
      fetchImpl,
    });

    expect(code).toBe(0);
    expect(stderr.read()?.toString() ?? "").toBe("");
    expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:4318/api/webhooks/ingest", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer ingest-tok",
      },
      body: JSON.stringify({
        runId: "run-1",
        externalMemberId: "scout-1",
        member: { role: "SCOUT" },
        event: { kind: "token_usage" },
        usage: { inputTokens: 120, outputTokens: 30, mode: "delta" },
      }),
    });
    expect(JSON.parse(stdout.read()?.toString() ?? "")).toMatchObject({ ok: true });
  });

  it("prints help cleanly and fails with code 1 on HTTP error", async () => {
    const stdout = new PassThrough();
    expect(await runEmitCli({ args: ["--help"], stdout, stderr: new PassThrough() })).toBe(0);
    expect(stdout.read()?.toString()).toContain("Usage: swarm-it emit");

    const stderr = new PassThrough();
    const code = await runEmitCli({
      args: ["--run-id", "run-1", "--event", "run_start"],
      stdout: new PassThrough(),
      stderr,
      fetchImpl: vi.fn(async () => new Response("bad", { status: 401 })),
    });
    expect(code).toBe(1);
    expect(stderr.read()?.toString()).toContain("HTTP 401");
  });
});
