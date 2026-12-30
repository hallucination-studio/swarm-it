import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  runApplyCli,
  runCancelCli,
  runDiffCli,
  runDoctorCli,
  runListCli,
  runLogsCli,
  runSetupCli,
  runSkillsCli,
  runStartCli,
  runStatusCli,
  runUiCli,
} from "../src/index.js";

function captureStream() {
  const stream = new PassThrough();
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", chunk => {
    text += chunk;
  });
  return { stream, read: () => text };
}

const nowIso = "2026-12-29T12:00:00.000Z";

function sampleRun(overrides: Record<string, unknown> = {}) {
  return {
    id: "abcd1234-5678-90ef-1111-222233334444",
    externalRunId: null,
    title: "Optimize SQLite hot path",
    requirement: "Add statement cache and index",
    repoPath: "/tmp/demo-repo",
    baseBranch: "main",
    integrationBranch: "swarm/abcd1234/root",
    cliType: "codex",
    workerClis: ["codex", "agy", "dsh"],
    profiles: [],
    gateZeroDecision: null,
    enableHedging: true,
    mode: "FISSION_AND",
    maxConcurrency: 4,
    candidateCount: 3,
    verifyCommand: "pnpm test",
    requireHumanApproval: false,
    rootNodeId: "node-1",
    status: "COMPLETED",
    progressPct: 100,
    progressSource: "frontier",
    totalNodes: 2,
    completedNodes: 2,
    readyNodes: 0,
    activeMemberCount: 0,
    totalMemberCount: 2,
    peakConcurrentMembers: 2,
    circuitBreakCount: 0,
    autoEscalationCount: 0,
    falsificationCount: 0,
    hedgedPulseCount: 0,
    tokenUsage: {
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 600,
      cacheWriteTokens: 0,
      totalTokens: 2100,
    },
    setupDurationMs: 1200,
    parallelDurationMs: 4500,
    summary: "Verified 2 parallel slices.",
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: nowIso,
    ...overrides,
  };
}

function sampleNode(overrides: Record<string, unknown> = {}) {
  return {
    id: "node-1",
    runId: "abcd1234-5678-90ef-1111-222233334444",
    parentNodeId: null,
    kind: "AND",
    status: "COMPLETED",
    title: "Optimize SQLite hot path",
    prompt: "Add statement cache and index",
    depth: 0,
    orderIndex: 0,
    dependsOnNodeIds: [],
    contract: {
      allowedPaths: [],
      forbiddenPaths: [],
      verifyCommand: "pnpm test",
      readOnly: false,
      maxToolCalls: 60,
      maxErrorStreak: 4,
    },
    candidateCount: 3,
    spawnedCandidates: 0,
    requireHumanApproval: false,
    winningProposalId: null,
    adjudicationRationale: null,
    attemptCount: 0,
    maxAttempts: 2,
    autoEscalated: false,
    baseBranch: "main",
    branchName: "swarm/abcd1234/root",
    worktreePath: "/tmp/demo-repo/.swarm-it/worktrees/root",
    commitSha: "deadbeef",
    mergedIntoParent: false,
    summary: "Verified 2 parallel slices.",
    lastOracle: {
      passed: true,
      command: "pnpm test",
      exitCode: 0,
      output: "All tests passed",
      violatedPaths: [],
      durationMs: 320,
      verifiedAt: nowIso,
    },
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: nowIso,
    ...overrides,
  };
}

describe("Agent Skills & Setup CLI (dsh / codex / anti / agents)", () => {
  let sandbox: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "swarm-skills-test-"));
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("installs, inspects, and uninstalls skills across dsh, codex, anti, and agents roots", async () => {
    const fakeHome = join(sandbox, "home");
    const fakeBin = join(fakeHome, ".local", "bin");
    mkdirSync(fakeHome, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      HOME: fakeHome,
      SWARM_HOME: join(fakeHome, ".swarm-it"),
      SWARM_BIN_DIR: fakeBin,
    };

    const out1 = captureStream();
    const err1 = captureStream();
    const code1 = await runSetupCli({
      args: ["--no-daemon", "--json"],
      env,
      stdout: out1.stream,
      stderr: err1.stream,
    });
    expect(code1, err1.read()).toBe(0);
    const setupRes = JSON.parse(out1.read());
    expect(setupRes.ok).toBe(true);
    expect(setupRes.skills.map((s: { target: string }) => s.target)).toEqual([
      "dsh",
      "codex",
      "anti",
      "agents",
    ]);

    for (const rel of [
      ".dsh/skills/swarm-it/SKILL.md",
      ".codex/skills/swarm-it/SKILL.md",
      ".gemini/config/skills/swarm-it/SKILL.md",
      ".agents/skills/swarm-it/SKILL.md",
    ]) {
      const p = join(fakeHome, rel);
      expect(existsSync(p), `Expected ${p}`).toBe(true);
      expect(readFileSync(p, "utf8")).toContain("name: swarm-it");
    }

    // Project-scoped skill installation (.dsh/skills & .agents/skills)
    const projDir = join(sandbox, "project");
    mkdirSync(projDir, { recursive: true });
    const outProj = captureStream();
    expect(
      await runSkillsCli({
        args: ["install", "--target", "dsh,agents", "--project"],
        cwd: projDir,
        env,
        stdout: outProj.stream,
      }),
    ).toBe(0);
    expect(existsSync(join(projDir, ".dsh/skills/swarm-it/SKILL.md"))).toBe(true);
    expect(existsSync(join(projDir, ".agents/skills/swarm-it/SKILL.md"))).toBe(true);

    // Doctor reports installed skills cleanly
    const outDoc = captureStream();
    expect(
      await runDoctorCli({
        args: ["--daemon", "http://127.0.0.1:59999", "--json"],
        env,
        stdout: outDoc.stream,
        fetchImpl: (async () => {
          throw new Error("offline");
        }) as unknown as typeof fetch,
      }),
    ).toBe(0);
    const docJson = JSON.parse(outDoc.read());
    expect(docJson.desktop).toBeUndefined();
    expect(docJson.skills.every((s: { installed: boolean }) => s.installed)).toBe(true);

    // UI command opens local Web Console directly (no desktop binary field)
    const outUi = captureStream();
    expect(
      await runUiCli({
        args: ["--daemon", "http://127.0.0.1:4318", "--no-open", "--json"],
        env,
        stdout: outUi.stream,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, version: "0.2.0", uptimeMs: 10 }), {
            status: 200,
          })) as unknown as typeof fetch,
      }),
    ).toBe(0);
    const uiJson = JSON.parse(outUi.read());
    expect(uiJson).toEqual({ url: "http://127.0.0.1:4318", launched: "none" });

    // Uninstall single target
    const outRm = captureStream();
    expect(
      await runSkillsCli({
        args: ["uninstall", "--target", "codex"],
        env,
        stdout: outRm.stream,
      }),
    ).toBe(0);
    expect(existsSync(join(fakeHome, ".codex/skills/swarm-it/SKILL.md"))).toBe(false);
    expect(existsSync(join(fakeHome, ".dsh/skills/swarm-it/SKILL.md"))).toBe(true);
  });
});

describe("Control Plane CLI (start, list, status, logs, diff, apply, cancel)", () => {
  it("triggers a Frontier run with --wait --apply --json and inspects history, diff, logs, and cancel", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const run = sampleRun();
    const node = sampleNode();

    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });

      if (url.endsWith("/api/runs") && method === "POST") {
        return new Response(
          JSON.stringify({ run: sampleRun({ status: "RUNNING", progressPct: 20 }), rootNode: node }),
          { status: 201 },
        );
      }
      if (url.endsWith("/api/runs") && method === "GET") {
        return new Response(JSON.stringify({ runs: [run] }), { status: 200 });
      }
      if (url.includes(`/api/runs/${run.id}`) && url.endsWith("/apply")) {
        return new Response(
          JSON.stringify({
            applied: true,
            branchName: "swarm/abcd1234/root",
            baseBranch: "main",
            message: "Applied verified diff cleanly.",
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/api/runs/${run.id}`) && url.endsWith("/diff")) {
        return new Response(
          JSON.stringify({
            diff: {
              memberId: run.id,
              branchName: "swarm/abcd1234/root",
              baseBranch: "main",
              aheadCommits: 2,
              files: [{ path: "src/db.ts", status: "M" }],
              unifiedDiff: "--- a/src/db.ts\n+++ b/src/db.ts\n@@ -1 +1 @@\n-old\n+new\n",
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/api/runs/${run.id}`) && url.endsWith("/cancel")) {
        return new Response(JSON.stringify(sampleRun({ status: "CANCELLED" })), { status: 200 });
      }
      if (url.includes(`/api/runs/${run.id}`)) {
        return new Response(
          JSON.stringify({
            run,
            nodes: [node],
            proposals: [{
              id: "prop-a", runId: run.id, nodeId: node.id, memberId: "mem-11112222", cliType: "dsh",
              title: "Recovered", summary: "Patch", status: "SELECTED", createdAt: nowIso,
              oracleResult: { passed: true, exitCode: 0, verifiedAt: nowIso },
            }],
            ledger: [],
            members: [
              {
                id: "mem-11112222",
                runId: run.id,
                nodeId: node.id,
                pulseKind: "IMPLEMENT",
                name: "impl-sqlite",
                role: "BUILDER",
                cliType: "dsh",
                status: "COMPLETED",
                currentWork: "Done",
                tokenUsage: run.tokenUsage,
                turnCount: 1,
                toolCallCount: 4,
                errorCount: 0,
                startedAt: nowIso,
                updatedAt: nowIso,
                completedAt: nowIso,
              },
            ],
            events: [
              {
                id: "evt-1",
                runId: run.id,
                nodeId: node.id,
                memberId: "mem-11112222",
                kind: "oracle_verified",
                summary: "Oracle passed pnpm test",
                createdAt: nowIso,
              },
            ],
            insights: {
              runId: run.id,
              peakConcurrentMembers: 2,
              readyFrontierWidth: 0,
              orNodeCount: 0,
              andNodeCount: 1,
              leafNodeCount: 1,
              oraclePassCount: 1,
              oracleFailCount: 0,
              circuitBreakCount: 0,
              autoEscalationCount: 0,
              falsificationPrunedCount: 0,
              hedgedPulseCount: 0,
              avgTokensPerCompletedNode: 1050,
              cacheHitRatio: 0.33,
              outputToInputRatio: 0.25,
              errorRate: 0,
              setupSharePct: 21,
              recommendations: [],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/members/mem-11112222/output")) {
        return new Response(
          JSON.stringify({ memberId: "mem-11112222", output: "PASS test/unit/db.test.ts\n", byteLength: 25 }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const baseOpts = {
      cwd: "/tmp/demo-repo",
      env: { SWARM_DAEMON_URL: "http://127.0.0.1:4318" },
      fetchImpl: mockFetch,
      pollIntervalMs: 10,
    };

    // 1. swarm-it start --wait --apply --json
    const startOut = captureStream();
    const startErr = captureStream();
    const startCode = await runStartCli({
      ...baseOpts,
      args: [
        "-m",
        "and",
        "--workers",
        "codex,agy,dsh",
        "-v",
        "pnpm test",
        "--wait",
        "--apply",
        "--json",
        "Add statement cache and index",
      ],
      stdout: startOut.stream,
      stderr: startErr.stream,
    });
    expect(startCode, startErr.read()).toBe(0);
    const startPayload = JSON.parse(startOut.read());
    expect(startPayload.run.status).toBe("COMPLETED");
    expect(startPayload.run.shortId).toBe("abcd1234");
    expect(startPayload.run.requirement).toBeUndefined();
    expect(startPayload.oracle.passed).toBe(true);
    expect(startPayload.nextSteps.diffStat).toBe("swarm-it diff abcd1234 --stat");
    expect(startPayload.nextSteps.apply).toBeNull();
    expect(startPayload.applyResult.applied).toBe(true);
    expect(calls[0]?.body).toMatchObject({
      mode: "FISSION_AND",
      workerClis: ["codex", "agy", "dsh"],
      verifyCommand: "pnpm test",
    });

    // 2. swarm-it list
    const listOut = captureStream();
    expect(await runListCli({ ...baseOpts, args: ["--here"], stdout: listOut.stream })).toBe(0);
    expect(listOut.read()).toContain("abcd1234");
    expect(listOut.read()).toContain("Optimize SQLite hot path");

    // 3. swarm-it status (prefix match!)
    const statusOut = captureStream();
    expect(await runStatusCli({ ...baseOpts, args: ["abcd1234"], stdout: statusOut.stream })).toBe(0);
    expect(statusOut.read()).toContain("Frontier Graph");
    expect(statusOut.read()).toContain("Oracle: PASS (exit 0) | impl-sqlite COMPLETED");
    expect(statusOut.read()).toContain("swarm-it diff abcd1234 --stat");
    expect(statusOut.read()).toContain("swarm-it apply abcd1234");
    const statusFullOut = captureStream();
    expect(await runStatusCli({ ...baseOpts, args: ["abcd1234", "--json", "--full"], stdout: statusFullOut.stream })).toBe(0);
    const statusFullJson = JSON.parse(statusFullOut.read());
    expect(statusFullJson.run.requirement).toBe("Add statement cache and index");
    run.completedNodes = 1;
    const partial = captureStream();
    expect(await runStatusCli({ ...baseOpts, args: ["abcd1234"], stdout: partial.stream })).toBe(0);
    expect(partial.read()).toContain("only 1/2 nodes completed");
    run.completedNodes = 2;
    expect(statusOut.read()).toContain("impl-sqlite (dsh)");

    // 4. swarm-it logs (default latest run in cwd!)
    const logsOut = captureStream();
    expect(await runLogsCli({ ...baseOpts, args: [], stdout: logsOut.stream })).toBe(0);
    expect(logsOut.read()).toContain("PASS test/unit/db.test.ts");

    // 5. swarm-it diff --stat
    const diffOut = captureStream();
    expect(await runDiffCli({ ...baseOpts, args: ["--stat"], stdout: diffOut.stream })).toBe(0);
    expect(diffOut.read()).toContain("src/db.ts");

    // 6. swarm-it apply & cancel
    const applyOut = captureStream();
    expect(await runApplyCli({ ...baseOpts, args: ["abcd1234"], stdout: applyOut.stream })).toBe(0);
    expect(applyOut.read()).toContain("Applied verified diff cleanly.");

    const cancelOut = captureStream();
    expect(await runCancelCli({ ...baseOpts, args: ["abcd1234"], stdout: cancelOut.stream })).toBe(0);
    expect(cancelOut.read()).toContain("Cancelled run");
  });
});
