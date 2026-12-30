import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  RunDetailResponseSchema,
  RunListResponseSchema,
  WebhookIngestResponseSchema,
  WsEventEnvelopeSchema,
  type WsEventEnvelope,
} from "@swarm-it/protocol";
import {
  runNodeScript,
  shimCliPath,
  startBuiltDaemon,
  stopChild,
  waitFor,
  type StartedDaemon,
} from "./helpers.js";

describe("Automated CLI & Webhook Orchestration E2E", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "swarm-webhook-e2e-"));
  let daemon: StartedDaemon | undefined;
  let socket: WebSocket | undefined;

  afterAll(async () => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close();
    }
    await stopChild(daemon?.child);
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("orchestrates an external CLI run with dynamic subagents, parent/child links, monotonic progress, and delta+cumulative tokens with zero manual setup", async () => {
    expect(existsSync(shimCliPath)).toBe(true);
    const dbPath = join(tempRoot, "orchestration.sqlite");
    daemon = await startBuiltDaemon({ dbPath });
    const { baseUrl, port } = daemon;

    // Subscribe to live WS events before running external CLI
    socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const wsEvents: WsEventEnvelope[] = [];
    socket.on("message", raw => {
      wsEvents.push(WsEventEnvelopeSchema.parse(JSON.parse(raw.toString())));
    });
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "subscribe" }));
    const pong = once(socket, "pong");
    socket.send(JSON.stringify({ type: "ping" }));
    await pong;

    // Verify clean zero-run baseline
    const emptyListRes = await fetch(`${baseUrl}/api/runs`);
    expect(emptyListRes.status).toBe(200);
    expect(RunListResponseSchema.parse(await emptyListRes.json()).runs).toEqual([]);

    // External script simulating a CLI Lead spawning 3 dynamic subagents,
    // reporting hooks (`swarm-it hook`), structured telemetry (`swarm-it emit`),
    // work items + delta & cumulative token usage (`POST /api/webhooks/ingest`).
    const orchestratorScript = join(tempRoot, "lead-orchestrator.mjs");
    writeFileSync(
      orchestratorScript,
      `
import { execFileSync } from "node:child_process";

const shim = process.env.SWARM_SHIM_CLI;
const daemonUrl = process.env.SWARM_DAEMON_URL;
const runId = process.env.SWARM_RUN_ID;

function runShim(args, stdin) {
  execFileSync(process.execPath, [shim, ...args], {
    env: process.env,
    input: stdin ? JSON.stringify(stdin) : undefined,
    stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
  });
}

async function ingest(payload) {
  const res = await fetch(\`\${daemonUrl}/api/webhooks/ingest\`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ runId, ...payload }),
  });
  if (!res.ok) {
    throw new Error(\`ingest failed \${res.status}: \${await res.text()}\`);
  }
  return res.json();
}

// 1. Lead fires real hook payloads via swarm-it hook codex
runShim(["hook", "codex"], {
  hook_event_name: "SessionStart",
  session_id: "lead-sess-1",
  model: "gpt-5.4",
  cwd: process.cwd(),
});
runShim(["hook", "codex"], {
  hook_event_name: "PreToolUse",
  session_id: "lead-sess-1",
  tool_name: "read_file",
  tool_input: { path: "packages/daemon/src/server/app.ts" },
});
runShim(["hook", "codex"], {
  hook_event_name: "PostToolUse",
  session_id: "lead-sess-1",
  tool_name: "read_file",
  usage: { input_tokens: 400, output_tokens: 150, cache_read_input_tokens: 100 },
});

// 2. Lead dynamically spawns 3 subagents with parent correlation via swarm-it emit
runShim([
  "emit",
  "--external-member-id", "sub-worker-api",
  "--parent", "lead",
  "--name", "API Worker",
  "--role", "WORKER",
  "--cli", "codex",
  "--model", "gpt-5.4-mini",
  "--event", "member_spawn",
  "--status", "ACTIVE",
  "--work", "Implementing webhook routes",
  "--input-tokens", "600",
  "--output-tokens", "250",
  "--cache-read-tokens", "150",
  "--usage-mode", "delta",
]);

runShim([
  "emit",
  "--external-member-id", "sub-scout-sec",
  "--parent", "lead",
  "--name", "Security Scout",
  "--role", "SCOUT",
  "--cli", "agy",
  "--event", "member_spawn",
  "--status", "TOOL_ACTIVE",
  "--tool", "grep_search",
  "--work", "Auditing auth boundaries",
  "--input-tokens", "300",
  "--output-tokens", "100",
  "--usage-mode", "cumulative",
]);

runShim([
  "emit",
  "--external-member-id", "sub-reviewer-qa",
  "--parent", "lead",
  "--name", "QA Reviewer",
  "--role", "REVIEWER",
  "--cli", "pi",
  "--event", "member_spawn",
  "--status", "ACTIVE",
  "--work", "Preparing integration assertions",
]);

// 3. Report progress & cumulative token watermark update (and stale lower cumulative report)
await ingest({
  externalMemberId: "sub-worker-api",
  member: { currentWork: "Completed webhook routes", status: "COMPLETED" },
  progress: { progressPct: 60 },
  usage: { inputTokens: 200, outputTokens: 100, cacheWriteTokens: 50, mode: "delta" },
});

// Cumulative watermark for sub-scout-sec grows from (300/100) -> (500/220/80 cacheRead)
runShim([
  "emit",
  "--external-member-id", "sub-scout-sec",
  "--event", "token_usage",
  "--status", "ACTIVE",
  "--work", "Verified loopback & bearer token checks",
  "--input-tokens", "500",
  "--output-tokens", "220",
  "--cache-read-tokens", "80",
  "--usage-mode", "cumulative",
]);

// Stale out-of-order lower cumulative report MUST NOT subtract tokens or regress progressPct=60
runShim([
  "emit",
  "--external-member-id", "sub-scout-sec",
  "--event", "token_usage",
  "--input-tokens", "250",
  "--output-tokens", "90",
  "--usage-mode", "cumulative",
]);

await ingest({
  externalMemberId: "sub-scout-sec",
  member: { status: "COMPLETED", currentWork: "Auth audit finished" },
  progress: { progressPct: 85 },
});

// Routine token_usage without progress MUST keep progressPct at 85
await ingest({
  externalMemberId: "sub-reviewer-qa",
  event: { kind: "token_usage", summary: "QA token usage" },
  member: { status: "COMPLETED", currentWork: "Signed off test matrix" },
  usage: { inputTokens: 200, outputTokens: 80, totalTokens: 280, mode: "delta" },
});
`,
      "utf8",
    );

    const cliResult = await runNodeScript(
      [
        shimCliPath,
        "run",
        "--daemon",
        baseUrl,
        "--title",
        "Automated CLI Team Run",
        "--requirement",
        "Implement and audit automated team orchestration",
        "--cli",
        "codex",
        "--",
        process.execPath,
        orchestratorScript,
      ],
      {
        cwd: tempRoot,
        env: { ...process.env, SWARM_SHIM_CLI: shimCliPath },
        timeoutMs: 30_000,
      },
    );

    expect(cliResult.code, `stderr:\n${cliResult.stderr}\nstdout:\n${cliResult.stdout}`).toBe(0);

    // Fetch runs via REST
    const listRes = await fetch(`${baseUrl}/api/runs`);
    expect(listRes.status).toBe(200);
    const { runs } = RunListResponseSchema.parse(await listRes.json());
    expect(runs).toHaveLength(1);
    const runId = runs[0].id;

    const detailRes = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(runId)}`);
    expect(detailRes.status).toBe(200);
    const detail = RunDetailResponseSchema.parse(await detailRes.json());

    // Exact run completion state
    expect(detail.run).toMatchObject({
      id: runId,
      title: "Automated CLI Team Run",
      requirement: "Implement and audit automated team orchestration",
      status: "COMPLETED",
      progressPct: 100,
      activeMemberCount: 0,
      totalMemberCount: 4,
    });
    expect(detail.run.peakConcurrentMembers).toBeGreaterThanOrEqual(3);

    // Verify all 4 members and parent/child relationships
    expect(detail.members).toHaveLength(4);
    const lead = detail.members.find(m => m.externalMemberId === "lead");
    const worker = detail.members.find(m => m.externalMemberId === "sub-worker-api");
    const scout = detail.members.find(m => m.externalMemberId === "sub-scout-sec");
    const reviewer = detail.members.find(m => m.externalMemberId === "sub-reviewer-qa");

    expect(lead).toBeDefined();
    expect(worker).toBeDefined();
    expect(scout).toBeDefined();
    expect(reviewer).toBeDefined();

    expect(lead!).toMatchObject({ role: "LEAD", status: "COMPLETED", model: "gpt-5.4", toolCallCount: 1 });
    expect(worker!).toMatchObject({
      role: "WORKER",
      parentMemberId: lead!.id,
      status: "COMPLETED",
      currentWork: "Completed webhook routes",
    });
    expect(scout!).toMatchObject({
      role: "SCOUT",
      parentMemberId: lead!.id,
      status: "COMPLETED",
      currentWork: "Auth audit finished",
    });
    expect(reviewer!).toMatchObject({
      role: "REVIEWER",
      parentMemberId: lead!.id,
      status: "COMPLETED",
      currentWork: "Signed off test matrix",
    });

    // Exact per-member token breakdown:
    // Lead: 400 in, 150 out, 100 cacheRead = 650 total
    expect(lead!.tokenUsage).toEqual({
      inputTokens: 400,
      outputTokens: 150,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      totalTokens: 650,
    });
    // Worker: (600+200) in, (250+100) out, 150 cacheRead, 50 cacheWrite = 1350 total
    expect(worker!.tokenUsage).toEqual({
      inputTokens: 800,
      outputTokens: 350,
      cacheReadTokens: 150,
      cacheWriteTokens: 50,
      totalTokens: 1350,
    });
    // Scout (cumulative watermark 300/100 -> 500/220/80, ignoring stale 250/90): 800 total
    expect(scout!.tokenUsage).toEqual({
      inputTokens: 500,
      outputTokens: 220,
      cacheReadTokens: 80,
      cacheWriteTokens: 0,
      totalTokens: 800,
    });
    // Reviewer: 200 in, 80 out = 280 total
    expect(reviewer!.tokenUsage).toEqual({
      inputTokens: 200,
      outputTokens: 80,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 280,
    });

    // Exact run-level token aggregation = sum of members
    expect(detail.run.tokenUsage).toEqual({
      inputTokens: 1900,
      outputTokens: 800,
      cacheReadTokens: 330,
      cacheWriteTokens: 50,
      totalTokens: 3080,
    });

    // RunInsights populated
    expect(detail.insights).toMatchObject({
      runId,
      peakConcurrentMembers: detail.run.peakConcurrentMembers,
      errorRate: 0,
    });
    expect(detail.insights.cacheHitRatio).toBeCloseTo(330 / (1900 + 330), 4);

    // Live WebSocket stream observed creation, subagents, and final completion
    await waitFor(
      () => wsEvents.some(e => e.type === "run.updated" && e.run.id === runId && e.run.status === "COMPLETED"),
      "WS run.updated COMPLETED event",
    );
    expect(wsEvents.some(e => e.type === "run.created" && e.run.id === runId)).toBe(true);
    expect(wsEvents.some(e => e.type === "member.updated" && e.runId === runId && e.member.externalMemberId === "sub-worker-api")).toBe(true);
    expect(wsEvents.some(e => e.type === "run.event" && e.runId === runId && e.event.kind === "run_complete")).toBe(true);

    const progressHistory = wsEvents
      .filter((e): e is Extract<WsEventEnvelope, { type: "run.updated" }> => e.type === "run.updated" && e.run.id === runId)
      .map(e => e.run.progressPct);
    expect(progressHistory).toContain(60);
    expect(progressHistory).toContain(85);
    expect(progressHistory[progressHistory.length - 1]).toBe(100);
    for (let i = 1; i < progressHistory.length; i++) {
      expect(progressHistory[i]).toBeGreaterThanOrEqual(progressHistory[i - 1]);
    }
  }, 45_000);

  it("auto-provisions runs via direct POST /api/webhooks/ingest with out-of-order parent correlation and no ghost members", async () => {
    const { baseUrl } = daemon!;

    // 1. Pure run-level webhook creates run with 0 members
    const runStartRes = await fetch(`${baseUrl}/api/webhooks/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        externalRunId: "direct-ext-run-1",
        run: {
          title: "Direct Webhook Run",
          requirement: "Auto-provision from webhook without swarm-it run",
          cliType: "generic",
        },
        event: { kind: "run_start", summary: "Started externally" },
      }),
    });
    expect(runStartRes.status).toBe(200);
    const startBody = WebhookIngestResponseSchema.parse(await runStartRes.json());
    expect(startBody.member).toBeNull();
    expect(startBody.run.totalMemberCount).toBe(0);

    // 2. Child registers BEFORE parent (out-of-order)
    const childRes = await fetch(`${baseUrl}/api/webhooks/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        externalRunId: "direct-ext-run-1",
        externalMemberId: "child-first",
        parentExternalMemberId: "parent-later",
        member: { name: "Child Worker", role: "WORKER", status: "ACTIVE", currentWork: "Exploring logs" },
        usage: { inputTokens: 120, outputTokens: 30 },
      }),
    });
    expect(childRes.status).toBe(200);
    const childBody = WebhookIngestResponseSchema.parse(await childRes.json());
    expect(childBody.member?.parentMemberId).toBeNull();

    // 3. Parent registers later -> automatically backfills child.parentMemberId
    const parentRes = await fetch(`${baseUrl}/api/webhooks/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        externalRunId: "direct-ext-run-1",
        externalMemberId: "parent-later",
        member: { name: "Lead Later", role: "LEAD", status: "ACTIVE", currentWork: "Synthesizing results" },
      }),
    });
    expect(parentRes.status).toBe(200);
    const parentBody = WebhookIngestResponseSchema.parse(await parentRes.json());

    // 4. Complete run -> transitions all active members to COMPLETED & activeMemberCount = 0
    const completeRes = await fetch(`${baseUrl}/api/webhooks/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        externalRunId: "direct-ext-run-1",
        event: { kind: "run_complete", summary: "All done" },
      }),
    });
    expect(completeRes.status).toBe(200);

    const detailRes = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(startBody.run.id)}`);
    const detail = RunDetailResponseSchema.parse(await detailRes.json());
    expect(detail.run).toMatchObject({
      status: "COMPLETED",
      progressPct: 100,
      activeMemberCount: 0,
      totalMemberCount: 2,
    });
    const resolvedChild = detail.members.find(m => m.id === childBody.member!.id);
    expect(resolvedChild?.parentMemberId).toBe(parentBody.member!.id);
    expect(resolvedChild?.status).toBe("COMPLETED");
  }, 20_000);
});
