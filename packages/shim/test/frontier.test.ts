import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  runAdjudicateCli,
  runDeliverCli,
  runEscalateCli,
  runFissionCli,
  runLedgerCli,
  runProposeCli,
} from "../src/frontier.js";

const ts = "2026-12-29T03:00:00Z";

function makeStreams() {
  let out = "";
  let err = "";
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on("data", chunk => { out += String(chunk); });
  stderr.on("data", chunk => { err += String(chunk); });
  return { stdout, stderr, getOut: () => out, getErr: () => err };
}

function makeBaseNode(overrides: Record<string, unknown> = {}) {
  return {
    id: "node-1",
    runId: "run-1",
    parentNodeId: null,
    kind: "OR",
    status: "RUNNING",
    title: "Root OR Node",
    prompt: "Explore solutions",
    depth: 0,
    orderIndex: 0,
    dependsOnNodeIds: [],
    contract: {},
    candidateCount: 3,
    spawnedCandidates: 3,
    requireHumanApproval: false,
    winningProposalId: null,
    adjudicationRationale: null,
    attemptCount: 0,
    maxAttempts: 2,
    autoEscalated: false,
    baseBranch: "main",
    branchName: "swarm/run-1/node-1",
    worktreePath: null,
    commitSha: null,
    mergedIntoParent: false,
    summary: null,
    lastOracle: null,
    createdAt: ts,
    updatedAt: ts,
    completedAt: null,
    ...overrides,
  };
}

describe("AND-OR frontier CLI commands", () => {
  const env = {
    SWARM_DAEMON_URL: "http://127.0.0.1:4318",
    SWARM_RUN_ID: "run-1",
    SWARM_NODE_ID: "node-1",
    SWARM_MEMBER_ID: "pulse-1",
    SWARM_CLI_TYPE: "codex",
  };

  it("submits competing proposals via swarm-it propose", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    const streams = makeStreams();
    const code = await runProposeCli({
      args: [
        "--title", "Sharded Write Queue",
        "--summary", "Eliminates lock contention across 8 shards",
        "--coupling-score", "9.5",
        "--verify-cmd", "pnpm test",
        "--slices-json", JSON.stringify([{ title: "ShardCore", prompt: "Build shard core", allowedPaths: ["src/shard/**"] }]),
      ],
      env,
      stdout: streams.stdout,
      stderr: streams.stderr,
      fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            proposal: {
              id: "prop-1",
              runId: "run-1",
              nodeId: "node-1",
              memberId: "pulse-1",
              cliType: "codex",
              lens: null,
              title: "Sharded Write Queue",
              summary: "Eliminates lock contention across 8 shards",
              contractSpec: null,
              verifyCommand: "pnpm test",
              couplingScore: 9.5,
              proposedSlices: capturedBody.proposedSlices,
              changedFiles: [],
              diffSummary: null,
              worktreePath: null,
              branchName: null,
              commitSha: null,
              oracleResult: null,
              judgeScore: null,
              judgeCritique: null,
              status: "SUBMITTED",
              createdAt: ts,
            },
            node: makeBaseNode(),
            fastTrackedWinner: false,
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    expect(code).toBe(0);
    expect(capturedUrl).toBe("http://127.0.0.1:4318/api/runs/run-1/nodes/node-1/proposals");
    expect(capturedBody.couplingScore).toBe(9.5);
    expect(streams.getOut()).toContain("Submitted proposal prop-1");
  });

  it("adjudicates an OR node and records winner + falsifications via swarm-it adjudicate", async () => {
    const streams = makeStreams();
    const code = await runAdjudicateCli({
      args: [
        "--winner", "prop-1",
        "--rationale", "Lowest coupling score and passed benchmark spike",
        "--verify-cmd", "pnpm test",
      ],
      env,
      stdout: streams.stdout,
      stderr: streams.stderr,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            node: makeBaseNode({ status: "COMPLETED", winningProposalId: "prop-1" }),
            winningProposal: {
              id: "prop-1",
              runId: "run-1",
              nodeId: "node-1",
              memberId: "pulse-1",
              cliType: "codex",
              title: "Sharded Write Queue",
              summary: "Selected",
              proposedSlices: [],
              changedFiles: [],
              status: "SELECTED",
              createdAt: ts,
            },
            spawnedChildren: [makeBaseNode({ id: "child-1", kind: "LEAF", parentNodeId: "node-1" })],
            recordedLedger: [
              {
                id: "led-1",
                runId: "run-1",
                nodeId: "node-1",
                memberId: null,
                source: "OR_REJECTION",
                hypothesis: "Global Mutex",
                evidence: "Bottlenecks above 4 writers",
                constraintRule: "Avoid global mutex",
                createdAt: ts,
              },
            ],
          }),
          { status: 200 },
        )) as typeof fetch,
    });

    expect(code).toBe(0);
    expect(streams.getOut()).toContain("winner=prop-1, spawned=1 AND slice(s), archived=1 falsification(s)");
  });

  it("fissions a node via --slice shorthand or --slices-json", async () => {
    let capturedBody: Record<string, unknown> = {};
    const streams = makeStreams();
    const code = await runFissionCli({
      args: [
        "--contract", "export interface Auth {}",
        "--verify-cmd", "pnpm test",
        "--slice", "Types::Define auth types::src/types/**",
        "--slice", "Store::Implement token store::src/store/**,test/store/**",
      ],
      env,
      stdout: streams.stdout,
      stderr: streams.stderr,
      fetchImpl: (async (_url: string | URL, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            parentNode: makeBaseNode({ kind: "AND" }),
            children: [
              makeBaseNode({ id: "c1", kind: "LEAF" }),
              makeBaseNode({ id: "c2", kind: "LEAF" }),
            ],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    expect(code).toBe(0);
    expect((capturedBody.slices as unknown[]).length).toBe(2);
    expect(streams.getOut()).toContain("into 2 parallel slice(s)");
  });

  it("escalates a blocked LEAF node into a local OR tournament", async () => {
    const streams = makeStreams();
    const code = await runEscalateCli({
      args: [
        "--reason", "SQLite WAL lock contention under burst writes",
        "--candidates", "3",
        "--hypothesis", "Batch transactions in ring buffer",
        "--hypothesis", "Per-worker journal queue",
      ],
      env,
      stdout: streams.stdout,
      stderr: streams.stderr,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            node: makeBaseNode({ kind: "OR", candidateCount: 3 }),
            ledgerEntry: {
              id: "led-2",
              runId: "run-1",
              nodeId: "node-1",
              memberId: "pulse-1",
              source: "AGENT_REPORT",
              hypothesis: "Naive direct writes",
              evidence: "SQLite WAL lock contention",
              constraintRule: "Do not issue unbatched writes",
              createdAt: ts,
            },
          }),
          { status: 200 },
        )) as typeof fetch,
    });

    expect(code).toBe(0);
    expect(streams.getOut()).toContain("3-way OR tournament");
  });

  it("returns exit code 0 when deliver passes Oracle and exit code 1 with diagnostics when Oracle rejects", async () => {
    const okStreams = makeStreams();
    const okCode = await runDeliverCli({
      args: ["--summary", "Implemented sharded store and tests"],
      env,
      stdout: okStreams.stdout,
      stderr: okStreams.stderr,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            accepted: true,
            node: makeBaseNode({ kind: "LEAF", status: "COMPLETED" }),
            oracle: {
              passed: true,
              command: "pnpm test",
              exitCode: 0,
              output: "PASS",
              violatedPaths: [],
              durationMs: 120,
              verifiedAt: ts,
            },
            ledgerEntry: null,
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(okCode).toBe(0);
    expect(okStreams.getOut()).toContain("Oracle PASSED");

    const failStreams = makeStreams();
    const failCode = await runDeliverCli({
      args: ["--summary", "Attempted quick patch"],
      env,
      stdout: failStreams.stdout,
      stderr: failStreams.stderr,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            accepted: false,
            node: makeBaseNode({ kind: "LEAF", status: "RUNNING" }),
            oracle: {
              passed: false,
              command: "pnpm test",
              exitCode: 1,
              output: "AssertionError: expected 200 to equal 401",
              violatedPaths: ["src/forbidden.ts"],
              durationMs: 95,
              verifiedAt: ts,
            },
            ledgerEntry: null,
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(failCode).toBe(1);
    expect(failStreams.getErr()).toContain("REJECTED node node-1");
    expect(failStreams.getErr()).toContain("src/forbidden.ts");
    expect(failStreams.getErr()).toContain("AssertionError");
  });

  it("reads and appends to the Falsification Ledger via swarm-it ledger", async () => {
    const addStreams = makeStreams();
    const addCode = await runLedgerCli({
      args: [
        "add",
        "--hypothesis", "Recursive regex parser",
        "--evidence", "Catastrophic backtracking on 10KB input",
        "--rule", "Use linear-time state machine",
      ],
      env,
      stdout: addStreams.stdout,
      stderr: addStreams.stderr,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            id: "led-9",
            runId: "run-1",
            nodeId: "node-1",
            memberId: "pulse-1",
            source: "AGENT_REPORT",
            hypothesis: "Recursive regex parser",
            evidence: "Catastrophic backtracking on 10KB input",
            constraintRule: "Use linear-time state machine",
            createdAt: ts,
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(addCode).toBe(0);
    expect(addStreams.getOut()).toContain("Recorded falsification led-9");
  });
});
