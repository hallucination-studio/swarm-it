import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  FalsificationEntry,
  FrontierNode,
  NodeProposal,
  RunDetailResponse,
  RunEventRecord,
  RunInsights,
  RunMember,
  TeamRun,
  TokenUsage,
  WsEventEnvelope,
} from "@swarm-it/protocol";
import App from "../src/App";
import { mockSockets, MockSocket } from "./socket";

const terminal = vi.hoisted(() => ({
  write: vi.fn(),
  reset: vi.fn(),
  fit: vi.fn(),
  dispose: vi.fn(),
  unsubscribe: vi.fn(),
  input: undefined as ((data: string) => void) | undefined,
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 91;
    rows = 28;
    open = vi.fn();
    loadAddon = vi.fn();
    write = terminal.write;
    reset = terminal.reset;
    dispose = terminal.dispose;
    onData(callback: (data: string) => void) {
      terminal.input = callback;
      return { dispose: terminal.unsubscribe };
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit = terminal.fit; } }));

const timestamp = "2026-12-29T08:30:00Z";

function tokens(overrides: Partial<TokenUsage> = {}): TokenUsage {
  const inputTokens = overrides.inputTokens ?? 0;
  const outputTokens = overrides.outputTokens ?? 0;
  const cacheReadTokens = overrides.cacheReadTokens ?? 0;
  const cacheWriteTokens = overrides.cacheWriteTokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: overrides.totalTokens ?? (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens),
  };
}

function makeRun(overrides: Partial<TeamRun> = {}): TeamRun {
  return {
    id: "run-1",
    title: "Refactor auth middleware",
    requirement: "Refactor auth middleware and add integration tests",
    repoPath: "/repo",
    baseBranch: "main",
    integrationBranch: null,
    cliType: "codex",
    workerClis: ["codex"],
    profiles: [],
    gateZeroDecision: null,
    enableHedging: true,
    mode: "EXPLORE_OR",
    maxConcurrency: 4,
    candidateCount: 3,
    verifyCommand: "pnpm test",
    requireHumanApproval: true,
    rootNodeId: "node-or-1",
    status: "AWAITING_HUMAN",
    progressPct: 45,
    totalNodes: 3,
    completedNodes: 1,
    readyNodes: 2,
    activeMemberCount: 1,
    totalMemberCount: 3,
    peakConcurrentMembers: 3,
    circuitBreakCount: 1,
    autoEscalationCount: 1,
    falsificationCount: 1,
    hedgedPulseCount: 0,
    tokenUsage: tokens({ inputTokens: 1200, outputTokens: 450, cacheReadTokens: 800, cacheWriteTokens: 50, totalTokens: 2500 }),
    setupDurationMs: 1250,
    parallelDurationMs: 5400,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function makeNode(overrides: Partial<FrontierNode> = {}): FrontierNode {
  return {
    id: "node-or-1",
    runId: "run-1",
    parentNodeId: null,
    kind: "OR",
    status: "AWAITING_ADJUDICATION",
    title: "Explore Auth Architecture",
    prompt: "Compare competing auth designs",
    depth: 0,
    orderIndex: 0,
    dependsOnNodeIds: [],
    contract: {
      interfaceSpec: "export interface SessionValidator {}",
      allowedPaths: ["src/auth/**"],
      forbiddenPaths: [],
      verifyCommand: "pnpm test",
      readOnly: false,
      maxToolCalls: 25,
      maxErrorStreak: 4,
    },
    candidateCount: 2,
    spawnedCandidates: 2,
    requireHumanApproval: true,
    winningProposalId: null,
    adjudicationRationale: null,
    attemptCount: 0,
    maxAttempts: 2,
    autoEscalated: false,
    baseBranch: "main",
    branchName: "swarm/run-1/root",
    worktreePath: null,
    commitSha: null,
    mergedIntoParent: false,
    summary: null,
    lastOracle: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    ...overrides,
  };
}

function makeProposal(overrides: Partial<NodeProposal> = {}): NodeProposal {
  return {
    id: "prop-1",
    runId: "run-1",
    nodeId: "node-or-1",
    memberId: "m-explorer",
    cliType: "codex",
    lens: "Contract-First & Low-Coupling",
    title: "Stateless Ed25519 Token Verifier",
    summary: "Zero shared DB lock during token verification",
    contractSpec: "export interface Verifier {}",
    verifyCommand: "pnpm test",
    couplingScore: 9.6,
    proposedSlices: [
      {
        key: "core",
        title: "Verifier Core",
        prompt: "Build verifier",
        allowedPaths: ["src/auth/**"],
        forbiddenPaths: [],
        dependsOn: [],
      },
    ],
    changedFiles: ["src/auth/spike.ts"],
    diffSummary: "+22 -0",
    worktreePath: "/repo/.swarm-it/worktrees/prop-1",
    branchName: "swarm/run-1/prop-1",
    commitSha: "abc111",
    oracleResult: null,
    judgeScore: null,
    judgeCritique: null,
    status: "SUBMITTED",
    createdAt: timestamp,
    ...overrides,
  };
}

function makeMember(overrides: Partial<RunMember> = {}): RunMember {
  return {
    id: "m-explorer",
    runId: "run-1",
    nodeId: "node-or-1",
    pulseKind: "EXPLORE",
    lens: "Contract-First & Low-Coupling",
    name: "or-c1",
    role: "EXPLORER",
    cliType: "codex",
    model: "gpt-5",
    status: "COMPLETED",
    currentWork: "Spiked Ed25519 verifier",
    currentTool: null,
    worktreePath: null,
    branchName: null,
    nativeSessionId: null,
    pid: null,
    tokenUsage: tokens({ inputTokens: 500, outputTokens: 200, cacheReadTokens: 300, totalTokens: 1000 }),
    turnCount: 2,
    toolCallCount: 4,
    errorCount: 0,
    repeatedErrorStreak: 0,
    circuitBreakReason: null,
    startedAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function makeInsights(runId: string, overrides: Partial<RunInsights> = {}): RunInsights {
  return {
    runId,
    peakConcurrentMembers: 3,
    readyFrontierWidth: 2,
    orNodeCount: 1,
    andNodeCount: 0,
    leafNodeCount: 1,
    oraclePassCount: 1,
    oracleFailCount: 1,
    circuitBreakCount: 1,
    autoEscalationCount: 1,
    falsificationPrunedCount: 1,
    hedgedPulseCount: 0,
    avgTokensPerCompletedNode: 1250,
    cacheHitRatio: 0.4,
    outputToInputRatio: 0.375,
    errorRate: 0.05,
    setupSharePct: 18,
    recommendations: [
      {
        id: "rec-1",
        severity: "info",
        title: "Attention loops intercepted",
        detail: "1 poisoned pulse reset into clean context.",
      },
    ],
    ...overrides,
  };
}

const ledgerEntry: FalsificationEntry = {
  id: "led-1",
  runId: "run-1",
  nodeId: "node-or-1",
  memberId: "m-worker",
  source: "CIRCUIT_BREAKER",
  hypothesis: "Global session table lock",
  evidence: "4 consecutive deadlock timeouts under load",
  constraintRule: "Do not introduce a global session lock; verify statelessly.",
  createdAt: timestamp,
};

const runEvent: RunEventRecord = {
  id: "ev-1",
  runId: "run-1",
  nodeId: "node-or-1",
  memberId: "m-worker",
  kind: "pre_tool_use",
  summary: "Editing auth.ts",
  currentWork: "Running edit_file: src/auth.ts",
  toolName: "edit_file",
  decisionAction: "allow",
  tokenDelta: tokens({ inputTokens: 100, outputTokens: 50, totalTokens: 150 }),
  durationMs: 420,
  createdAt: timestamp,
};

let routes: Record<string, unknown>;
const request = vi.fn(async (url: string, init: RequestInit) => {
  const key = init.method + " " + url;
  if (!(key in routes)) throw new Error("Unexpected request " + key);
  const result = await routes[key];
  if (result instanceof Response) return result;
  if (result === null) return new Response(null, { status: 204 });
  return Response.json(result);
});

beforeEach(() => {
  vi.clearAllMocks();
  mockSockets();
  vi.stubEnv("VITE_DAEMON_URL", "");
  vi.stubGlobal("fetch", request);
  const run = makeRun();
  const rootNode = makeNode();
  const prop1 = makeProposal();
  const explorer = makeMember();
  const worker = makeMember({
    id: "m-worker",
    name: "Auth Builder",
    pulseKind: "IMPLEMENT",
    role: "BUILDER",
    status: "TOOL_ACTIVE",
    currentWork: "Editing src/auth.ts",
    currentTool: "edit_file",
    worktreePath: "/repo/.worktrees/worker",
    branchName: "swarm/worker",
    pid: 42,
    tokenUsage: tokens({ inputTokens: 700, outputTokens: 250, cacheReadTokens: 500, cacheWriteTokens: 50, totalTokens: 1500 }),
    turnCount: 2,
    toolCallCount: 6,
    errorCount: 1,
  });
  const detail: RunDetailResponse = {
    run,
    nodes: [rootNode],
    proposals: [prop1],
    ledger: [ledgerEntry],
    members: [explorer, worker],
    events: [runEvent],
    insights: makeInsights(run.id),
  };
  routes = {
    "GET /api/health": { ok: true, uptimeMs: 5, version: "0.2.0" },
    "GET /api/runs": { runs: [run] },
    "GET /api/runs/run-1": detail,
    "GET /api/members/m-explorer/output": { memberId: "m-explorer", output: "", byteLength: 0 },
    "GET /api/members/m-worker/output": { memberId: "m-worker", output: "", byteLength: 0 },
    "GET /api/members/m-worker/diff": {
      memberId: "m-worker",
      branchName: "swarm/worker",
      baseBranch: "main",
      aheadCommits: 2,
      files: [{ path: "src/auth.ts", status: "M" }, { path: "test/auth.test.ts", status: "A" }],
      unifiedDiff: "@@ -1 +1 @@\n-old line\n+new line",
    },
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const body = (path: string, method = "POST") => {
  const call = request.mock.calls.find(([url, init]) => url === "/api" + path && init.method === method);
  expect(call, method + " " + path).toBeDefined();
  return JSON.parse(String(call![1].body ?? "{}"));
};
const emit = (event: WsEventEnvelope) => act(() => MockSocket.instances[0].receive(event));

async function mount() {
  render(<App />);
  await screen.findByText("Auth Builder", { selector: "strong" });
  const socket = MockSocket.instances[0];
  act(() => socket.open());
  expect(screen.getByText("Connected")).toBeTruthy();
  expect(socket.frames()).toContainEqual({ type: "subscribe" });
  expect(socket.frames()).toContainEqual({ type: "subscribe", runId: "run-1" });
  return socket;
}

it("renders full empty-state AND-OR frontier shell immediately without blocking", async () => {
  let resolveHealth!: (value: unknown) => void;
  routes["GET /api/health"] = new Promise(resolve => { resolveHealth = resolve; });
  routes["GET /api/runs"] = { runs: [] };

  render(<App />);

  expect(screen.getByText("Connecting...")).toBeTruthy();
  expect(screen.getByLabelText("Requirement")).toBeTruthy();
  expect(screen.getByLabelText("Execution mode")).toBeTruthy();
  expect(screen.getByRole("button", { name: /Start Run/ })).toBeTruthy();
  expect(screen.getByText(/0% Overall Progress/)).toBeTruthy();
  expect(screen.getByText("0 Active Pulses")).toBeTruthy();
  expect(screen.getByText("0 Total Tokens")).toBeTruthy();

  await act(async () => resolveHealth({ ok: true, version: "0.2.0", uptimeMs: 10 }));
  await waitFor(() => expect(MockSocket.instances).toHaveLength(1));
  act(() => MockSocket.instances[0].open());
  expect(screen.getByText("Connected")).toBeTruthy();
});

it("submits an AND-OR frontier requirement with mode, concurrency, and verifyCommand", async () => {
  routes["GET /api/runs"] = { runs: [] };
  const queuedRun = makeRun({
    id: "run-queued",
    title: "Build webhook CLI",
    requirement: "Build webhook CLI",
    status: "QUEUED",
    progressPct: 0,
    totalNodes: 1,
    completedNodes: 0,
    activeMemberCount: 0,
    totalMemberCount: 0,
    tokenUsage: tokens(),
  });
  routes["POST /api/runs"] = {
    run: queuedRun,
    rootNode: makeNode({ id: "root-q", runId: "run-queued", status: "READY" }),
    launchCommand: "swarm-it run --run-id run-queued -- pi",
  };
  routes["GET /api/runs/run-queued"] = {
    run: queuedRun,
    nodes: [makeNode({ id: "root-q", runId: "run-queued", status: "READY" })],
    proposals: [],
    ledger: [],
    members: [],
    events: [],
    insights: makeInsights("run-queued", { peakConcurrentMembers: 0, cacheHitRatio: 0, errorRate: 0, recommendations: [] }),
  };

  render(<App />);
  await waitFor(() => expect(MockSocket.instances).toHaveLength(1));
  act(() => MockSocket.instances[0].open());

  fill("Requirement", "Build webhook CLI");
  fill("Workspace path", "/workspace/app");
  fill("Verify command", "pnpm test");
  fill("CLI runner", "pi");
  click("Start Run");

  await screen.findByText(/swarm-it run --run-id run-queued -- pi/);
  expect(body("/runs")).toMatchObject({
    requirement: "Build webhook CLI",
    repoPath: "/workspace/app",
    verifyCommand: "pnpm test",
    cliType: "pi",
    mode: "EXPLORE_OR",
    maxConcurrency: 4,
    candidateCount: 3,
  });
  expect(screen.getByRole("heading", { name: "Build webhook CLI" })).toBeTruthy();
});

it("displays AND-OR frontier tree, competing OR proposals, 1-click human adjudication, falsification ledger, and live WS updates", async () => {
  await mount();

  expect(screen.getByText(/Human Checkpoint Active/)).toBeTruthy();
  expect(screen.getByText("Explore Auth Architecture")).toBeTruthy();
  expect(screen.getByText("Stateless Ed25519 Token Verifier")).toBeTruthy();
  expect(screen.getByText("No Oracle result")).toBeTruthy();
  expect(screen.getByText("Decoupling 9.6/10")).toBeTruthy();
  expect(screen.getByText(/Do not introduce a global session lock/)).toBeTruthy();
  expect(screen.getByText("1 active / 3 pulses")).toBeTruthy();
  expect(screen.getByText("2,500 Total Tokens")).toBeTruthy();

  // Human clicks "Select Winner & Freeze Contract" on the OR proposal!
  const selectedProp = makeProposal({ status: "SELECTED" });
  const spawnedLeaf = makeNode({
    id: "node-leaf-1",
    parentNodeId: "node-or-1",
    kind: "LEAF",
    status: "RUNNING",
    title: "Verifier Core",
  });
  routes["POST /api/runs/run-1/nodes/node-or-1/adjudicate"] = {
    node: makeNode({ status: "RUNNING", winningProposalId: "prop-1", adjudicationRationale: "Best decoupling" }),
    winningProposal: selectedProp,
    spawnedChildren: [spawnedLeaf],
    recordedLedger: [],
  };
  routes["GET /api/runs/run-1"] = {
    run: makeRun({ status: "RUNNING", progressPct: 60 }),
    nodes: [
      makeNode({ status: "RUNNING", winningProposalId: "prop-1", adjudicationRationale: "Best decoupling" }),
      spawnedLeaf,
    ],
    proposals: [selectedProp],
    ledger: [ledgerEntry],
    members: [makeMember()],
    events: [runEvent],
    insights: makeInsights("run-1"),
  };

  click(/Select Winner & Freeze Contract/);
  await waitFor(() => expect(body("/runs/run-1/nodes/node-or-1/adjudicate")).toMatchObject({
    winningProposalId: "prop-1",
  }));
  await screen.findByText("Verifier Core");

  // Live WS ledger & node updates
  emit({
    type: "ledger.created",
    runId: "run-1",
    entry: {
      id: "led-2",
      runId: "run-1",
      nodeId: "node-leaf-1",
      memberId: null,
      source: "ORACLE_FAILURE",
      hypothesis: "Missing null check",
      evidence: "exit 1",
      constraintRule: "Guard empty bearer header before Ed25519 verify.",
      createdAt: timestamp,
    },
  });
  expect(await screen.findByText(/Guard empty bearer header/)).toBeTruthy();
});

it("manages PTY terminals and worktree diffs cleanly", async () => {
  const socket = await mount();
  emit({ type: "member.pty_data", runId: "run-1", memberId: "m-worker", chunk: "before\r\n" });

  click("Terminals");
  const pane = within(await screen.findByRole("article"));
  expect(pane.getByText("Auth Builder")).toBeTruthy();
  expect(pane.getByText("PID 42")).toBeTruthy();
  expect(terminal.write).toHaveBeenCalledExactlyOnceWith("before\r\n");

  terminal.input!("ls");
  expect(socket.frames()).toContainEqual({ type: "pty.input", memberId: "m-worker", data: "ls" });

  click("Diffs");
  await screen.findByText("src/auth.ts");
  expect(screen.getByText("test/auth.test.ts")).toBeTruthy();

  routes["POST /api/runs/run-1/cancel"] = { run: makeRun({ status: "CANCELLED", activeMemberCount: 0 }) };
  click("Overview");
  click("Cancel Run");
  await screen.findByText("CANCELLED");
  body("/runs/run-1/cancel");
});

it("shows proposal evidence and withholds apply for a partial historical completion", async () => {
  const detail = routes["GET /api/runs/run-1"] as RunDetailResponse;
  detail.run = makeRun({ status: "COMPLETED", totalNodes: 9, completedNodes: 6, integrationBranch: "partial" });
  routes["GET /api/runs"] = { runs: [detail.run] };
  detail.proposals = [makeProposal({ oracleResult: {
    passed: false, exitCode: 7, output: "Check failed", durationMs: 10, verifiedAt: timestamp, violatedPaths: [],
  } })];
  await mount();
  expect(screen.getByText(/Only 6\/9 nodes completed/)).toBeTruthy();
  expect(screen.getByText("Oracle FAIL (exit 7)")).toBeTruthy();
  expect(screen.getByText("Check failed")).toBeTruthy();
  expect(screen.queryByText(/swarm-it apply/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Apply Verified Branch" })).toBeNull();
});

it("copies the visible short-ID commands including apply for a run with an integration branch", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const run = makeRun({ id: "abcdef12-3456", integrationBranch: "swarm/integration" });
  routes["GET /api/runs"] = { runs: [makeRun(), run] };
  routes[`GET /api/runs/${run.id}`] = {
    run, nodes: [], proposals: [], ledger: [], members: [], events: [], insights: makeInsights(run.id),
  };

  await mount();
  fill("Active run", run.id);
  await screen.findByText("#abcdef12", { ignore: "aside *" });
  const commands = ["swarm-it status abcdef12", "swarm-it diff abcdef12", "swarm-it apply abcdef12"];
  for (const command of commands) expect(screen.getByText(command, { selector: "code" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Apply Verified Branch" })).toBeNull();
  click("Copy CLI");
  await screen.findByRole("button", { name: "Copied" });
  expect(writeText).toHaveBeenCalledExactlyOnceWith(commands.join("\n"));

  fill("Active run", "run-1");
  await screen.findByText("swarm-it status run-1", { selector: "code" });
  writeText.mockRejectedValueOnce(new Error("Clipboard access denied"));
  click("Copy CLI");
  await screen.findByRole("button", { name: "Copy manually" });
  expect(writeText).toHaveBeenLastCalledWith("swarm-it status run-1\nswarm-it diff run-1");
});

it("filters archived sessions without changing the active run or its CLI commands", async () => {
  const active = makeRun();
  const completed = makeRun({
    id: "run-2", title: "Ship webhook support", requirement: "Finish billing integration", status: "COMPLETED",
  });
  const failed = makeRun({
    id: "run-3", title: "Fix cache expiry", requirement: "Remove stale entries", status: "FAILED",
  });
  routes["GET /api/runs"] = { runs: [active, completed, failed] };
  await mount();

  const sidebar = within(screen.getByRole("complementary"));
  const search = sidebar.getByLabelText("Filter sessions");
  const selectStatus = (name: string) => {
    fireEvent.click(sidebar.getByRole("button", { name, pressed: false }));
    expect(sidebar.getByRole("button", { name, pressed: true })).toBeTruthy();
  };
  const expectCards = (...visible: TeamRun[]) => {
    for (const run of [active, completed, failed]) {
      expect(sidebar.queryByText(run.title) !== null, run.title).toBe(visible.includes(run));
    }
  };
  expect(sidebar.getByRole("button", { name: "All", pressed: true })).toBeTruthy();
  expectCards(active, completed, failed);
  fireEvent.change(search, { target: { value: "  InTeGrAtIoN  " } });
  expectCards(active, completed);
  selectStatus("Active");
  expectCards(active);
  selectStatus("Completed");
  expectCards(completed);
  selectStatus("Failed");
  expectCards();
  fireEvent.change(search, { target: { value: "" } });
  expectCards(failed);

  const select = screen.getByLabelText("Active run") as HTMLSelectElement;
  expect(select.value).toBe(active.id);
  expect(Array.from(select.options, option => option.value)).toEqual(expect.arrayContaining([active.id, completed.id, failed.id]));
  expect(screen.getByText("#run-1")).toBeTruthy();
  expect(screen.getByText("swarm-it status run-1", { selector: "code" })).toBeTruthy();
  expect(screen.getByText("swarm-it diff run-1", { selector: "code" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy CLI" })).toBeTruthy();
  expect(screen.queryByText(/swarm-it apply/)).toBeNull();
});
