import { describe, expect, it } from "vitest";
import { type RunDetailResponse } from "@swarm-it/protocol";
import { buildCompactRunSummary, formatNextStepsText } from "../src/summary.js";

const nowIso = "2026-12-30T06:00:00.000Z";

function makeVerboseDetail(overrides: Partial<RunDetailResponse> = {}): RunDetailResponse {
  const hugeText = "X".repeat(8000);
  const runId = "f1a71775-1111-2222-3333-444455556666";
  const nodeId = "node-root-1";
  const detail: RunDetailResponse = {
    run: {
      id: runId,
      externalRunId: null,
      title: "Agent-first polish",
      requirement: hugeText,
      repoPath: "/tmp/repo",
      baseBranch: "main",
      integrationBranch: "swarm/f1a71775/root",
      cliType: "codex",
      workerClis: ["codex", "agy", "pi"],
      profiles: [],
      gateZeroDecision: null,
      enableHedging: true,
      mode: "EXPLORE_OR",
      maxConcurrency: 4,
      candidateCount: 3,
      verifyCommand: "pnpm test",
      requireHumanApproval: false,
      rootNodeId: nodeId,
      status: "COMPLETED",
      progressPct: 100,
      progressSource: "frontier",
      totalNodes: 1,
      completedNodes: 1,
      readyNodes: 0,
      activeMemberCount: 0,
      totalMemberCount: 3,
      peakConcurrentMembers: 3,
      circuitBreakCount: 0,
      autoEscalationCount: 0,
      falsificationCount: 1,
      hedgedPulseCount: 0,
      tokenUsage: {
        inputTokens: 1000,
        outputTokens: 400,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
        totalTokens: 1600,
      },
      setupDurationMs: 500,
      parallelDurationMs: 3200,
      summary: "Compact JSON default adopted.",
      createdAt: "2026-12-30T05:59:00.000Z",
      updatedAt: nowIso,
      completedAt: nowIso,
    },
    nodes: [
      {
        id: nodeId,
        runId,
        parentNodeId: null,
        kind: "OR",
        status: "COMPLETED",
        title: "Root OR",
        prompt: hugeText,
        depth: 0,
        orderIndex: 0,
        dependsOnNodeIds: [],
        contract: {
          interfaceSpec: hugeText,
          allowedPaths: [],
          forbiddenPaths: [],
          verifyCommand: "pnpm test",
          readOnly: false,
          maxToolCalls: 60,
          maxErrorStreak: 4,
        },
        candidateCount: 3,
        spawnedCandidates: 3,
        requireHumanApproval: false,
        winningProposalId: "prop-win",
        adjudicationRationale: "Lowest coupling",
        attemptCount: 0,
        maxAttempts: 2,
        autoEscalated: false,
        baseBranch: "main",
        branchName: "swarm/f1a71775/root",
        worktreePath: "/tmp/repo/.swarm-it/worktrees/root",
        commitSha: "abc123",
        mergedIntoParent: false,
        summary: "Done",
        lastOracle: {
          passed: true,
          command: "pnpm test",
          exitCode: 0,
          output: hugeText,
          violatedPaths: [],
          durationMs: 420,
          verifiedAt: nowIso,
        },
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: nowIso,
      },
    ],
    proposals: [
      {
        id: "prop-win",
        runId,
        nodeId,
        memberId: "mem-1",
        cliType: "codex",
        lens: "Contract-First",
        title: "Compact DTO",
        summary: hugeText,
        contractSpec: hugeText,
        verifyCommand: "pnpm test",
        couplingScore: 9,
        proposedSlices: [],
        changedFiles: ["packages/protocol/src/dto.ts", "packages/shim/src/summary.ts"],
        diffSummary: hugeText,
        worktreePath: "/tmp/repo/.swarm-it/worktrees/c1",
        branchName: "swarm/f1a71775/c1",
        commitSha: "def456",
        oracleResult: {
          passed: true,
          command: "pnpm test",
          exitCode: 0,
          output: hugeText,
          violatedPaths: [],
          durationMs: 410,
          verifiedAt: nowIso,
        },
        judgeScore: 94,
        judgeCritique: "Clean contract",
        status: "SELECTED",
        createdAt: nowIso,
      },
    ],
    ledger: [
      {
        id: "led-1",
        runId,
        nodeId,
        memberId: "mem-2",
        source: "OR_REJECTION",
        hypothesis: "Dump raw events",
        evidence: "75KB output truncated tool call",
        constraintRule: "Keep default --json compact",
        createdAt: nowIso,
      },
    ],
    members: [],
    events: [],
    insights: {
      runId,
      peakConcurrentMembers: 3,
      readyFrontierWidth: 0,
      orNodeCount: 1,
      andNodeCount: 0,
      leafNodeCount: 0,
      oraclePassCount: 1,
      oracleFailCount: 0,
      circuitBreakCount: 0,
      autoEscalationCount: 0,
      falsificationPrunedCount: 1,
      hedgedPulseCount: 0,
      avgTokensPerCompletedNode: 1600,
      cacheHitRatio: 0.2,
      outputToInputRatio: 0.4,
      errorRate: 0,
      setupSharePct: 12,
      recommendations: [
        {
          id: "rec-1",
          severity: "info",
          title: "Healthy OR exploration",
          detail: "All contenders verified cleanly.",
        },
      ],
    },
    ...overrides,
  };
  return detail;
}

describe("buildCompactRunSummary", () => {
  it("dramatically shrinks verbose RunDetailResponse payloads while keeping actionable fields", () => {
    const detail = makeVerboseDetail();
    const rawBytes = JSON.stringify(detail, null, 2).length;
    const compact = buildCompactRunSummary(detail, { daemonUrl: "http://127.0.0.1:4318" });
    const compactBytes = JSON.stringify(compact, null, 2).length;

    expect(compactBytes).toBeLessThan(rawBytes * 0.1);
    expect(compact.run.shortId).toBe("f1a71775");
    expect(compact.run.durationMs).toBe(60_000);
    expect(compact.winner?.id).toBe("prop-win");
    expect(compact.changedFiles).toEqual([
      "packages/protocol/src/dto.ts",
      "packages/shim/src/summary.ts",
    ]);
    expect(compact.oracle?.passed).toBe(true);
    expect(compact.oracle?.failureTail).toBe("");
    expect(compact.ledgerCount).toBe(1);
    expect(compact.ledgerRules).toEqual(["[OR_REJECTION] Keep default --json compact"]);
    expect(compact.nextSteps.diffStat).toBe("swarm-it diff f1a71775 --stat");
    expect(compact.nextSteps.apply).toBe("swarm-it apply f1a71775");

    const text = formatNextStepsText(compact);
    expect(text).toContain("swarm-it diff f1a71775 --stat");
    expect(text).toContain("swarm-it apply f1a71775");
  });

  it("truncates oracle output only on failure and includes adjudicate step when AWAITING_HUMAN", () => {
    const detail = makeVerboseDetail();
    detail.run.status = "AWAITING_HUMAN";
    detail.nodes[0]!.status = "AWAITING_ADJUDICATION";
    detail.nodes[0]!.lastOracle = {
      passed: false,
      command: "pnpm test",
      exitCode: 1,
      output: `${"A".repeat(2000)}\nFAIL src/foo.test.ts`,
      violatedPaths: ["outside.ts"],
      durationMs: 300,
      verifiedAt: nowIso,
    };

    const compact = buildCompactRunSummary(detail, { maxFailureOutputChars: 120 });
    expect(compact.oracle?.passed).toBe(false);
    expect(compact.oracle?.failureTail).toContain("truncated");
    expect(compact.oracle?.failureTail).toContain("FAIL src/foo.test.ts");
    expect(compact.oracle?.violatedPaths).toEqual(["outside.ts"]);
    expect(compact.nextSteps.adjudicate).toContain("swarm-it adjudicate --run-id");
    expect(compact.nextSteps.apply).toBeNull();
  });

  it("withholds nextSteps.apply for partially completed runs", () => {
    const detail = makeVerboseDetail();
    detail.run.completedNodes = 1;
    detail.run.totalNodes = 2;
    const compact = buildCompactRunSummary(detail);
    expect(compact.nextSteps.apply).toBeNull();
    expect(compact.nextSteps.diffStat).toBe("swarm-it diff f1a71775 --stat");
  });
});
