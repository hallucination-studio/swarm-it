import { describe, expect, it } from "vitest";
import * as protocol from "../src/index.js";

const timestamp = "2026-12-29T02:00:00Z";
const runId = "run-1";
const rootNodeId = "node-root";
const memberId = "pulse-1";

const tokenUsage = {
  inputTokens: 1200,
  outputTokens: 450,
  cacheReadTokens: 800,
  cacheWriteTokens: 100,
  totalTokens: 1650,
} satisfies protocol.TokenUsage;

const oracle = {
  passed: true,
  command: "pnpm test",
  exitCode: 0,
  output: "All 12 tests passed",
  violatedPaths: [],
  durationMs: 420,
  verifiedAt: timestamp,
} satisfies protocol.OracleResult;

const rootNode = {
  id: rootNodeId,
  runId,
  parentNodeId: null,
  kind: "OR",
  status: "RUNNING",
  title: "Explore caching & sharding architecture",
  prompt: "Design and benchmark competing approaches",
  depth: 0,
  orderIndex: 0,
  dependsOnNodeIds: [],
  contract: {
    interfaceSpec: "export interface CacheStore { get(k: string): Promise<string | null>; }",
    allowedPaths: ["packages/**"],
    forbiddenPaths: ["packages/legacy/**"],
    verifyCommand: "pnpm test",
    readOnly: false,
    maxToolCalls: 25,
    maxErrorStreak: 4,
  },
  candidateCount: 3,
  spawnedCandidates: 3,
  requireHumanApproval: false,
  winningProposalId: null,
  adjudicationRationale: null,
  attemptCount: 0,
  maxAttempts: 2,
  autoEscalated: false,
  baseBranch: "main",
  branchName: "swarm/run-1/root",
  worktreePath: "/repo/.swarm-it/worktrees/root",
  commitSha: null,
  mergedIntoParent: false,
  summary: null,
  lastOracle: oracle,
  createdAt: timestamp,
  updatedAt: timestamp,
  completedAt: null,
} satisfies protocol.FrontierNode;

const proposal = {
  id: "prop-1",
  runId,
  nodeId: rootNodeId,
  memberId,
  cliType: "codex",
  lens: "Contract-First & Low-Coupling",
  title: "Ring-buffered write-through store",
  summary: "Splits storage adapter and HTTP layer with zero shared mutable state",
  contractSpec: "export interface Store {}",
  verifyCommand: "pnpm test",
  couplingScore: 9.2,
  proposedSlices: [
    {
      key: "types",
      title: "Shared Store Types",
      prompt: "Define Store interfaces",
      allowedPaths: ["src/types/**"],
      forbiddenPaths: [],
      verifyCommand: "pnpm typecheck",
      interfaceSpec: null,
      dependsOn: [],
    },
    {
      key: "sqlite",
      title: "SQLite Store Implementation",
      prompt: "Implement SQLite Store",
      allowedPaths: ["src/db/**"],
      forbiddenPaths: [],
      verifyCommand: "pnpm test",
      interfaceSpec: null,
      dependsOn: ["types"],
    },
  ],
  changedFiles: ["src/types/store.ts"],
  diffSummary: "+18 -0 across 1 file",
  worktreePath: "/repo/.swarm-it/worktrees/prop-1",
  branchName: "swarm/run-1/prop-1",
  commitSha: "abc1234",
  oracleResult: oracle,
  judgeScore: 91,
  judgeCritique: "Cleanest interface decoupling and verified spike.",
  status: "SELECTED",
  createdAt: timestamp,
} satisfies protocol.NodeProposal;

const ledgerEntry = {
  id: "led-1",
  runId,
  nodeId: rootNodeId,
  memberId: "pulse-2",
  source: "OR_REJECTION",
  hypothesis: "Global singleton lock table",
  evidence: "Serializes concurrent writers above N=4 (measured 3.8x latency spike)",
  constraintRule: "Do not introduce a global write lock; partition state per shard.",
  createdAt: timestamp,
} satisfies protocol.FalsificationEntry;

const run = {
  id: runId,
  externalRunId: null,
  title: "Refactor protocol contracts",
  requirement: "Build AND-OR frontier orchestration",
  repoPath: "/repo",
  baseBranch: "main",
  integrationBranch: "swarm/run-1/root",
  cliType: "codex",
  workerClis: ["codex", "agy"],
  profiles: [],
  gateZeroDecision: null,
  enableHedging: true,
  mode: "EXPLORE_OR",
  maxConcurrency: 6,
  candidateCount: 3,
  verifyCommand: "pnpm test",
  requireHumanApproval: false,
  rootNodeId,
  status: "RUNNING",
  progressPct: 50,
  progressSource: "frontier",
  totalNodes: 4,
  completedNodes: 2,
  readyNodes: 2,
  activeMemberCount: 2,
  totalMemberCount: 5,
  peakConcurrentMembers: 3,
  circuitBreakCount: 1,
  autoEscalationCount: 1,
  falsificationCount: 2,
  hedgedPulseCount: 0,
  tokenUsage,
  setupDurationMs: 1800,
  parallelDurationMs: 12400,
  summary: null,
  createdAt: timestamp,
  updatedAt: timestamp,
  completedAt: null,
} satisfies protocol.TeamRun;

const member = {
  id: memberId,
  runId,
  nodeId: rootNodeId,
  pulseKind: "EXPLORE",
  lens: "Contract-First & Low-Coupling",
  externalMemberId: "pulse-ext-1",
  parentMemberId: null,
  name: "or-explore-1",
  role: "EXPLORER",
  cliType: "codex",
  model: "gpt-5.4",
  status: "ACTIVE",
  currentWork: "Spiking decoupled store contract",
  currentTool: null,
  worktreePath: "/repo/.swarm-it/worktrees/prop-1",
  branchName: "swarm/run-1/prop-1",
  nativeSessionId: "sess-1",
  pid: 4242,
  tokenUsage,
  turnCount: 2,
  toolCallCount: 5,
  errorCount: 0,
  repeatedErrorStreak: 0,
  circuitBreakReason: null,
  startedAt: timestamp,
  updatedAt: timestamp,
  completedAt: null,
} satisfies protocol.RunMember;

const runEvent = {
  id: "evt-1",
  runId,
  nodeId: rootNodeId,
  memberId,
  kind: "oracle_verified",
  summary: "Oracle passed: pnpm test",
  currentWork: "Verifying delivery",
  toolName: null,
  decisionAction: "allow",
  tokenDelta: {
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 150,
  },
  durationMs: 420,
  createdAt: timestamp,
} satisfies protocol.RunEventRecord;

const insights = {
  runId,
  peakConcurrentMembers: 3,
  readyFrontierWidth: 2,
  orNodeCount: 1,
  andNodeCount: 1,
  leafNodeCount: 2,
  oraclePassCount: 2,
  oracleFailCount: 1,
  circuitBreakCount: 1,
  autoEscalationCount: 1,
  falsificationPrunedCount: 2,
  hedgedPulseCount: 0,
  avgTokensPerCompletedNode: 825,
  cacheHitRatio: 0.4,
  outputToInputRatio: 0.375,
  errorRate: 0,
  setupSharePct: 12.68,
  recommendations: [
    {
      id: "rec-1",
      severity: "info",
      title: "Healthy AND-OR frontier parallelism",
      detail: "Frontier width matches concurrency slots with active falsification pruning.",
    },
  ],
} satisfies protocol.RunInsights;

describe("chatroom & toy legacy removal guarantees", () => {
  it("removes chatroom mailbox schemas in favor of AND-OR frontier transitions", () => {
    const exportedKeys = Object.keys(protocol);
    for (const removed of [
      "TeamMessageSchema",
      "SendTeamMessageRequestSchema",
      "SpawnTeammateRequestSchema",
      "QueuePushRequestSchema",
      "QueueClaimRequestSchema",
      "RunWorkItemSchema",
    ]) {
      expect(exportedKeys).not.toContain(removed);
    }
  });
});

describe("constants and AND-OR frontier enums", () => {
  it("exports DEFAULT_DAEMON_PORT = 4318 and DEFAULT_EXPLORATION_LENSES", () => {
    expect(protocol.DEFAULT_DAEMON_PORT).toBe(4318);
    expect(protocol.DEFAULT_EXPLORATION_LENSES.length).toBeGreaterThanOrEqual(4);
  });

  it("validates FrontierNodeKind, FrontierNodeStatus, PulseKind, RunMode, and FalsificationSource", () => {
    expect(protocol.FrontierNodeKindSchema.options).toEqual(["OR", "AND", "LEAF"]);
    expect(protocol.RunModeSchema.options).toEqual(["EXPLORE_OR", "FISSION_AND", "DIRECT_LEAF"]);
    expect(protocol.PulseKindSchema.options).toEqual([
      "EXPLORE",
      "ADJUDICATE",
      "FISSION",
      "IMPLEMENT",
      "INTEGRATE",
    ]);
    expect(protocol.MemberStatusSchema.options).toContain("CIRCUIT_BROKEN");
    expect(protocol.RunStatusSchema.options).toContain("AWAITING_HUMAN");
    expect(protocol.FalsificationSourceSchema.options).toEqual([
      "ORACLE_FAILURE",
      "CIRCUIT_BREAKER",
      "OR_REJECTION",
      "MERGE_CONFLICT",
      "SCOPE_VIOLATION",
      "AGENT_REPORT",
    ]);
  });
});

describe("AND-OR entities & contracts", () => {
  it("validates FrontierNode, ContractSpec defaults, NodeProposal, and FalsificationEntry", () => {
    expect(protocol.FrontierNodeSchema.parse(rootNode)).toEqual(rootNode);
    const minimalContract = protocol.ContractSpecSchema.parse({});
    expect(minimalContract.maxToolCalls).toBe(30);
    expect(minimalContract.maxErrorStreak).toBe(4);
    expect(minimalContract.readOnly).toBe(false);
    expect(minimalContract.allowedPaths).toEqual([]);

    expect(protocol.NodeProposalSchema.parse(proposal)).toEqual(proposal);
    expect(protocol.FalsificationEntrySchema.parse(ledgerEntry)).toEqual(ledgerEntry);
  });

  it("validates TeamRun, RunMember pulse fields, and RunInsights", () => {
    expect(protocol.TeamRunSchema.parse(run)).toEqual(run);
    expect(protocol.RunMemberSchema.parse(member)).toEqual(member);
    expect(protocol.RunInsightsSchema.parse(insights)).toEqual(insights);
  });
});

describe("Frontier transition DTOs & WebSocket events", () => {
  it("validates CreateRunRequest, SubmitProposal, AdjudicateNode, FissionNode, EscalateNode, and DeliverNode", () => {
    const createReq = protocol.CreateRunRequestSchema.parse({
      requirement: "  Design distributed cache  ",
      mode: "EXPLORE_OR",
      maxConcurrency: 8,
      candidateCount: 3,
      verifyCommand: "pnpm test",
      requireHumanApproval: true,
    });
    expect(createReq.requirement).toBe("Design distributed cache");
    expect(createReq.maxConcurrency).toBe(8);

    expect(
      protocol.SubmitProposalRequestSchema.parse({
        title: "Approach A",
        summary: "Lock-free ring buffer",
        couplingScore: 8.5,
      }).title,
    ).toBe("Approach A");

    expect(
      protocol.AdjudicateNodeRequestSchema.parse({
        winningProposalId: "prop-1",
        rationale: "Passed spike benchmark with lowest coupling",
      }).winningProposalId,
    ).toBe("prop-1");

    expect(
      protocol.FissionNodeRequestSchema.parse({
        interfaceSpec: "export type ID = string;",
        verifyCommand: "pnpm test",
        slices: [
          { title: "Core", prompt: "Build core", allowedPaths: ["src/core/**"] },
          { title: "API", prompt: "Build API", allowedPaths: ["src/api/**"], dependsOn: ["Core"] },
        ],
      }).slices,
    ).toHaveLength(2);

    expect(
      protocol.EscalateNodeRequestSchema.parse({
        reason: "Deadlock under concurrent writes",
        candidateCount: 3,
        hypotheses: ["MVCC snapshot", "Actor queue", "Sharded mutex"],
      }).hypotheses,
    ).toHaveLength(3);

    const deliverRes = protocol.DeliverNodeResponseSchema.parse({
      accepted: true,
      node: { ...rootNode, status: "COMPLETED" },
      oracle,
      ledgerEntry: null,
    });
    expect(deliverRes.accepted).toBe(true);
  });

  it("validates RunDetailResponse and new WebSocket event envelopes", () => {
    const detail = protocol.RunDetailResponseSchema.parse({
      run,
      nodes: [rootNode],
      proposals: [proposal],
      ledger: [ledgerEntry],
      members: [member],
      events: [runEvent],
      insights,
    });
    expect(detail.nodes).toHaveLength(1);
    expect(detail.proposals).toHaveLength(1);
    expect(detail.ledger).toHaveLength(1);

    const envelopes: protocol.WsEventEnvelope[] = [
      { type: "run.created", run },
      { type: "run.updated", run, insights },
      { type: "node.updated", runId, node: rootNode },
      { type: "proposal.updated", runId, proposal },
      { type: "ledger.created", runId, entry: ledgerEntry },
      { type: "member.updated", runId, member },
      { type: "run.event", runId, event: runEvent },
      { type: "member.pty_data", runId, memberId, chunk: "hello" },
      { type: "member.pty_snapshot", runId, memberId, output: "hello" },
    ];
    for (const env of envelopes) {
      expect(protocol.WsEventEnvelopeSchema.parse(env)).toEqual(env);
    }
  });

  it("validates CompactRunResultSchema for agent-facing CLI output", () => {
    const parsed = protocol.CompactRunResultSchema.parse({
      daemonUrl: "http://127.0.0.1:4318",
      run: {
        id: runId,
        shortId: runId.slice(0, 8),
        title: run.title,
        status: run.status,
        mode: run.mode,
        progressPct: 100,
        durationMs: 12000,
        repoPath: run.repoPath,
        baseBranch: run.baseBranch,
        integrationBranch: run.integrationBranch,
        verifyCommand: run.verifyCommand,
        summary: run.summary,
        completedNodes: 1,
        totalNodes: 1,
        totalMemberCount: 1,
        totalTokens: 150,
      },
      winner: null,
      oracle: {
        passed: true,
        exitCode: 0,
        command: "pnpm test",
        violatedPaths: [],
        durationMs: 420,
        failureTail: "",
      },
      changedFiles: ["src/index.ts"],
      proposals: [],
      nodes: [],
      ledgerCount: 0,
      ledgerRules: [],
      insights: {
        peakConcurrentMembers: 1,
        oraclePassCount: 1,
        oracleFailCount: 0,
        circuitBreakCount: 0,
        autoEscalationCount: 0,
        recommendations: [],
      },
      nextSteps: {
        status: "swarm-it status run-1",
        logs: "swarm-it logs run-1",
        diffStat: "swarm-it diff run-1 --stat",
        diff: "swarm-it diff run-1",
        apply: "swarm-it apply run-1",
        adjudicate: null,
        ui: "http://127.0.0.1:4318",
      },
    });
    expect(parsed.oracle?.passed).toBe(true);
    expect(parsed.nextSteps.apply).toBe("swarm-it apply run-1");
  });
});
