import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  inferCliTypeFromCommand,
  parseRunArgs,
  runWrappedCommand,
} from "../src/index.js";

function makeRunResponse(overrides: { runId?: string; memberId?: string; webhookToken?: string } = {}) {
  const now = "2026-12-26T00:00:00.000Z";
  const runId = overrides.runId ?? "run-123";
  const memberId = overrides.memberId ?? "mem-lead-1";
  return {
    ok: true as const,
    run: {
      id: runId,
      externalRunId: null,
      title: "Test run",
      requirement: "Test requirement",
      repoPath: "/tmp/repo",
      baseBranch: "main",
      cliType: "codex" as const,
      status: "RUNNING" as const,
      progressPct: 0,
      totalWorkItems: 0,
      completedWorkItems: 0,
      activeMemberCount: 1,
      totalMemberCount: 1,
      peakConcurrentMembers: 1,
      tokenUsage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
      },
      createdAt: now,
      updatedAt: now,
    },
    member: {
      id: memberId,
      runId,
      externalMemberId: "lead",
      parentMemberId: null,
      name: "codex-lead",
      role: "LEAD" as const,
      cliType: "codex" as const,
      model: null,
      status: "ACTIVE" as const,
      currentWork: "Running",
      currentTool: null,
      worktreePath: null,
      branchName: null,
      nativeSessionId: null,
      pid: null,
      tokenUsage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
      },
      turnCount: 0,
      toolCallCount: 0,
      errorCount: 0,
      startedAt: now,
      updatedAt: now,
    },
    webhookToken: overrides.webhookToken ?? "lead-secret-token",
    decision: { action: "allow" as const },
  };
}

describe("parseRunArgs", () => {
  it("parses flags and preserves wrapped command flags after --", () => {
    const parsed = parseRunArgs(
      [
        "--daemon",
        "http://127.0.0.1:4999///",
        "--run-id",
        "ext-run-1",
        "--title",
        "Build UI",
        "--requirement",
        "Implement dashboard",
        "--repo",
        "/work/repo",
        "--cli",
        "codex",
        "--",
        "codex",
        "--help",
        "--full-auto",
      ],
      {},
      "/fallback",
    );

    expect(parsed).toEqual({
      help: false,
      daemonUrl: "http://127.0.0.1:4999",
      runId: "ext-run-1",
      title: "Build UI",
      requirement: "Implement dashboard",
      repoPath: "/work/repo",
      cliType: "codex",
      ingestToken: undefined,
      command: ["codex", "--help", "--full-auto"],
    });
  });

  it("defaults daemon, repo, and inferred cliType", () => {
    const parsed = parseRunArgs(["--", "pi", "--version"], {}, "/current/dir");
    expect(parsed.daemonUrl).toBe("http://127.0.0.1:4318");
    expect(parsed.repoPath).toBe("/current/dir");
    expect(parsed.cliType).toBe("pi");
    expect(parsed.title).toBe("pi --version");
    expect(parsed.requirement).toBe("pi --version");
  });

  it("infers cliType from command basename", () => {
    expect(inferCliTypeFromCommand("/usr/local/bin/codex")).toBe("codex");
    expect(inferCliTypeFromCommand("agy.cmd")).toBe("agy");
    expect(inferCliTypeFromCommand("pi")).toBe("pi");
    expect(inferCliTypeFromCommand("node")).toBe("generic");
  });
});

describe("runWrappedCommand", () => {
  it("injects swarm env vars into child process and reports run_complete on exit 0", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ url: String(url), body });
      return Response.json(makeRunResponse({ runId: "run-abc", memberId: "mem-lead", webhookToken: "tok-xyz" }));
    });

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await runWrappedCommand({
      args: [
        "--daemon",
        "http://127.0.0.1:4318",
        "--run-id",
        "ext-1",
        "--title",
        "Verify env",
        "--requirement",
        "Check env injection",
        "--cli",
        "generic",
        "--",
        process.execPath,
        "-e",
        [
          "const req = ['SWARM_DAEMON_URL','SWARM_RUN_ID','SWARM_MEMBER_ID','SWARM_WEBHOOK_URL','SWARM_TOKEN'];",
          "for (const k of req) { if (!process.env[k]) process.exit(2); }",
          "if (process.env.SWARM_RUN_ID !== 'run-abc') process.exit(3);",
          "if (process.env.SWARM_MEMBER_ID !== 'mem-lead') process.exit(4);",
          "if (process.env.SWARM_WEBHOOK_URL !== 'http://127.0.0.1:4318/api/webhooks/lifecycle/mem-lead') process.exit(5);",
          "if (process.env.SWARM_TOKEN !== 'tok-xyz') process.exit(6);",
        ].join(" "),
      ],
      env: {},
      stdout,
      stderr,
      fetchImpl,
      stdio: "ignore",
    });

    expect(code).toBe(0);
    expect(stderr.read()?.toString() ?? "").toBe("");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url).toBe("http://127.0.0.1:4318/api/webhooks/ingest");
    expect(requests[0]!.body).toMatchObject({
      runId: "ext-1",
      externalRunId: "ext-1",
      run: {
        title: "Verify env",
        requirement: "Check env injection",
        cliType: "generic",
        status: "RUNNING",
      },
      externalMemberId: "lead",
      member: {
        role: "LEAD",
        cliType: "generic",
        status: "ACTIVE",
      },
      event: { kind: "run_start" },
    });
    expect(requests[1]!.body).toMatchObject({
      runId: "run-abc",
      memberId: "mem-lead",
      run: { status: "COMPLETED", progressPct: 100 },
      member: { status: "COMPLETED" },
      event: { kind: "run_complete" },
      progress: { progressPct: 100 },
    });
  });

  it("reports run_fail and returns child non-zero exit code", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(makeRunResponse({ runId: "run-fail-1", memberId: "mem-fail-1" }));
    });

    const code = await runWrappedCommand({
      args: ["--cli", "codex", "--", process.execPath, "-e", "process.exit(7)"],
      env: {},
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      fetchImpl,
      stdio: "ignore",
    });

    expect(code).toBe(7);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({
      runId: "run-fail-1",
      memberId: "mem-fail-1",
      run: { status: "FAILED" },
      member: { status: "FAILED" },
      event: { kind: "run_fail", error: "Command exited with code 7" },
    });
  });

  it("returns 1 when missing command or ingest fails", async () => {
    const stderr = new PassThrough();
    expect(
      await runWrappedCommand({
        args: ["--title", "Missing cmd"],
        stdout: new PassThrough(),
        stderr,
      }),
    ).toBe(1);
    expect(stderr.read()?.toString()).toContain("Missing command");

    const stderr2 = new PassThrough();
    expect(
      await runWrappedCommand({
        args: ["--", process.execPath, "-e", "process.exit(0)"],
        stdout: new PassThrough(),
        stderr: stderr2,
        fetchImpl: vi.fn(async () => new Response("nope", { status: 503 })),
      }),
    ).toBe(1);
    expect(stderr2.read()?.toString()).toContain("HTTP 503");
  });

  it("omits run.title and run.requirement when --run-id is passed without explicit flags", async () => {
    const parsed = parseRunArgs(["--run-id", "ui-run-1", "--", "codex", "--full-auto"], {}, "/repo");
    expect(parsed.title).toBeUndefined();
    expect(parsed.requirement).toBeUndefined();

    const requests: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(makeRunResponse({ runId: "ui-run-1", memberId: "mem-lead-2" }));
    });

    const code = await runWrappedCommand({
      args: ["--run-id", "ui-run-1", "--cli", "codex", "--", process.execPath, "-e", "process.exit(0)"],
      env: {},
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      fetchImpl,
      stdio: "ignore",
    });

    expect(code).toBe(0);
    expect(requests[0]!.run).toEqual({
      repoPath: process.cwd(),
      cliType: "codex",
      status: "RUNNING",
    });
    expect((requests[0]!.run as Record<string, unknown>).title).toBeUndefined();
    expect((requests[0]!.run as Record<string, unknown>).requirement).toBeUndefined();
  });
});
