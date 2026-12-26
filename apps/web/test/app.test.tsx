import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentProfile, ProbeReport, Task, Team, TeamMember, WsEventEnvelope } from "@swarm-it/protocol";
import App from "../src/App";
import { taskWaves } from "../src/components/TeamDagTab";
import { mockSockets, MockSocket } from "./socket";

const terminal = vi.hoisted(() => ({
  write: vi.fn(), fit: vi.fn(), dispose: vi.fn(), unsubscribe: vi.fn(),
  input: undefined as ((data: string) => void) | undefined,
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 91;
    rows = 28;
    open = vi.fn();
    loadAddon = vi.fn();
    write = terminal.write;
    dispose = terminal.dispose;
    onData(callback: (data: string) => void) {
      terminal.input = callback;
      return { dispose: terminal.unsubscribe };
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit = terminal.fit; } }));

const timestamp = "2026-10-11T12:30:00Z";
const dates = { createdAt: timestamp, updatedAt: timestamp };
const team: Team = { ...dates, name: "Platform", id: "t", repoPath: "/repo", baseBranch: "main", status: "ACTIVE" };
const profile: AgentProfile = {
  ...dates, name: "Primary", id: "p", tier: "T2_BUILDER", cliType: "codex", binaryPath: "/bin/codex",
  args: [], env: {}, probeStatus: "UNPROBED", passRate: 0,
};
const report: ProbeReport = {
  profileId: "p", status: "TOOL_UNSTABLE", steps: { readOk: true, editOk: false, hookOk: true },
  totalDurationMs: 985, firstTokenLatencyMs: 100, error: "Edit failed", probedAt: timestamp,
};
const member: TeamMember = {
  ...dates, id: "m", teamId: "t", profileId: "p", name: "Ada", role: "BUILDER", lifecycleState: "IDLE",
  strikeCount: 1, continuationCount: 0, maxContinuationTurns: 20, toolErrorCount: 0, worktreePath: "/repo/ada",
};
function task(id: string, dependsOn: string[] = []): Task {
  return { ...dates, id, title: id, teamId: "t", dependsOn, specMarkdown: "Implement", allowedPaths: ["src"],
    verifyCommand: "pnpm test", status: "PENDING" };
}
const tasks = [task("Ship", ["Compile", "Plan"]), task("Plan"), task("Compile", ["Plan"])];
const diff = {
  memberId: "m", branchName: "feature/ada", baseBranch: "main", aheadCommits: 2,
  files: [{ path: "src/a", status: "M" }, { path: "src/b", status: "A" }, { path: "src/c", status: "D" }],
  unifiedDiff: "@@ -1 +1 @@\n-old line\n+new line",
};
const message = { id: "msg", teamId: "t", toMemberId: "m", content: "Check files", taskId: "Plan", hopCount: 4, createdAt: timestamp };
const detail = { team, members: [member], tasks };

let routes: Record<string, unknown>;
const request = vi.fn(async (url: string, init: RequestInit) => {
  const key = init.method + " " + url;
  if (!(key in routes)) throw new Error("Unexpected request " + key);
  const result = routes[key];
  if (result instanceof Response) return result;
  if (result === null) return new Response(null, { status: 204 });
  return Response.json(result);
});

beforeEach(() => {
  vi.clearAllMocks();
  mockSockets();
  vi.stubEnv("VITE_DAEMON_URL", "");
  vi.stubGlobal("fetch", request);
  routes = {
    "GET /api/health": { ok: true, uptimeMs: 5, version: "1" },
    "GET /api/teams": [team],
    "GET /api/profiles": [profile],
    "GET /api/teams/t": detail,
    "GET /api/teams/t/mailbox": [message],
    "GET /api/teams/t/events": [{
      id: "e", teamId: "t", memberId: "m", eventKind: "pre_tool_use", stateBefore: "WORKING",
      stateAfter: "TOOL_ACTIVE", decisionAction: "deny", boundaryViolation: true, createdAt: timestamp,
    }],
    "GET /api/profiles/p/scorecard": {
      profileId: "p", totalTasks: 12, completedTasks: 10, firstPassCount: 9, firstPassRate: 0.75,
      boundaryViolations: 1, escalationCount: 2, avgDurationMs: 678,
    },
    "GET /api/members/m/diff": diff,
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const body = (path: string, method = "POST") => {
  const call = request.mock.calls.find(([url, init]) => url === "/api" + path && init.method === method);
  expect(call, method + " " + path).toBeDefined();
  return JSON.parse(String(call![1].body ?? "{}"));
};
const emit = (event: WsEventEnvelope) => act(() => MockSocket.instances[0].receive(event));

async function mount() {
  render(<App />);
  await screen.findByText("Ada", { selector: "strong" });
  const socket = MockSocket.instances[0];
  act(() => socket.open());
  expect(screen.getByText("Connected")).toBeTruthy();
  expect(socket.frames()).toContainEqual({ type: "subscribe", teamId: "t" });
  return socket;
}

it("navigates all five tabs and tears down terminal listeners and sockets", async () => {
  const socket = await mount();
  click("PTY Terminals");
  await screen.findByLabelText("Prompt for Ada");
  click("Profiles & Calibration");
  expect(await screen.findByText("75%")).toBeTruthy();
  expect(terminal.dispose).toHaveBeenCalledOnce();
  expect(terminal.unsubscribe).toHaveBeenCalledOnce();
  click("Worktree Diff & Merge");
  await screen.findByText("src/a");
  click("Mailbox & Webhooks");
  expect(screen.getByText("Check files")).toBeTruthy();
  click("Team & Task DAG");
  expect(screen.getByText("Task DAG")).toBeTruthy();
  cleanup();
  expect(socket.readyState).toBe(3);
});

it("offers exactly the protocol CLIs, creates, edits and deletes a profile", async () => {
  const created = { ...profile, id: "pi", cliType: "pi", name: "Scout", binaryPath: "/bin/pi", tier: "T3_SCOUT" };
  routes["POST /api/profiles"] = { profile: created };
  routes["GET /api/profiles/pi/scorecard"] = routes["GET /api/profiles/p/scorecard"];
  routes["PATCH /api/profiles/pi"] = { ...created, name: "Explorer" };
  routes["DELETE /api/profiles/pi"] = null;
  await mount();
  click("Profiles & Calibration");
  click("Create Profile");
  expect(within(screen.getByLabelText("CLI type")).getAllByRole("option").map(o => o.textContent)).toEqual(["codex", "agy", "pi"]);
  fill("Profile name", "Scout");
  fill("CLI type", "pi");
  fill("Binary path", "/bin/pi");
  fill("Tier", "T3_SCOUT");
  fill("Arguments", "--flag abc");
  fill("Environment", "LANG=C\nX=a=b");
  click("Create Profile");
  const scout = await screen.findByText("Scout");
  expect(body("/profiles")).toEqual({
    name: "Scout", cliType: "pi", binaryPath: "/bin/pi", args: ["--flag", "abc"], env: { LANG: "C", X: "a=b" }, tier: "T3_SCOUT",
  });
  const panel = within(scout.closest("article")!);
  fireEvent.click(panel.getByRole("button", { name: "Edit" }));
  fill("Profile name", "Explorer");
  click("Save Changes");
  await screen.findByText("Explorer");
  expect(body("/profiles/pi", "PATCH")).toMatchObject({ name: "Explorer" });
  fireEvent.click(panel.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(screen.queryByText("Explorer")).toBeNull());
  body("/profiles/pi", "DELETE");
});

it("renders probe steps, latency and scorecard, applies the downgrade and accepts live probe reports", async () => {
  routes["POST /api/profiles/p/probe"] = { report };
  const unstable = { ...profile, tier: "T3_SCOUT", probeStatus: report.status, probeDetails: report } as const;
  routes["PATCH /api/profiles/p"] = unstable;
  await mount();
  click("Profiles & Calibration");
  await screen.findByText("Rolling Scorecard");
  expect((await screen.findAllByRole("cell")).map(cell => cell.textContent)).toEqual(["12", "10", "75%", "1", "2", "678 ms"]);
  click("Run 15s Calibration Probe");
  await screen.findByText("TOOL_UNSTABLE");
  body("/profiles/p/probe");
  for (const text of ["readOk · Pass", "editOk · Fail", "hookOk · Pass", "Edit failed", /100 ms.*985 ms/, /Downgrade recommended/]) {
    expect(screen.getByText(text)).toBeTruthy();
  }
  click("Apply T3_SCOUT");
  await screen.findByText("T3_SCOUT applied");
  expect(body("/profiles/p", "PATCH")).toEqual({ tier: "T3_SCOUT" });
  emit({ type: "probe.updated", profileId: "p", profile: unstable, report: { ...report, status: "VERIFIED" } });
  expect(screen.getByText("VERIFIED")).toBeTruthy();
  expect(screen.queryByText(/Downgrade recommended/)).toBeNull();
});

it("creates a team and a member, changes subscriptions and excludes stale team events", async () => {
  const next = { ...team, id: "t2", name: "Core", repoPath: "/core" };
  routes["POST /api/teams"] = next;
  routes["GET /api/teams/t2"] = { team: next, members: [], tasks: [] };
  routes["GET /api/teams/t2/mailbox"] = [];
  routes["GET /api/teams/t2/events"] = [];
  routes["POST /api/teams/t2/members"] = { ...member, id: "b", teamId: "t2", name: "Ben", role: "LEAD" };
  const socket = await mount();
  click("Create Team");
  fill("Team name", "Core");
  fill("Repository path", "/core");
  click("Create Team");
  await screen.findByText("Add members from your agent profiles.");
  expect(body("/teams")).toEqual({ name: "Core", repoPath: "/core", baseBranch: "main" });
  expect(socket.frames().slice(-2)).toEqual([{ type: "unsubscribe", teamId: "t" }, { type: "subscribe", teamId: "t2" }]);
  click("Add Member");
  fill("Member name", "Ben");
  click("Add Member");
  await screen.findByText("Ben");
  expect(body("/teams/t2/members")).toEqual({ name: "Ben", role: "LEAD", profileId: "p" });
  emit({ type: "task.updated", teamId: "t", task: task("Ignore") });
  expect(screen.queryByText("Ignore")).toBeNull();
  emit({ type: "team.updated", team: { ...next, name: "New core" } });
  expect(screen.getByRole("heading", { name: "New core" })).toBeTruthy();
  fill("Active team", "t");
  await screen.findByText("Ada", { selector: "strong" });
});

it("computes dependency waves, handles cycles and creates tasks with explicit boundaries", async () => {
  expect(taskWaves([task("x", ["y"]), task("y", ["x"])]).map(([depth]) => depth)).toEqual([Infinity]);
  routes["POST /api/teams/t/tasks"] = task("Release", ["Plan", "Ship"]);
  await mount();
  for (const [index, title] of ["Plan", "Compile", "Ship"].entries()) {
    const wave = screen.getByText("Wave " + index).closest("section")!;
    expect(within(wave).getByRole("heading", { name: title })).toBeTruthy();
  }
  click("Create Task");
  fill("Title", "Release");
  fill("Specification (Markdown)", "Build it");
  fill("Allowed paths", "apps/web, packages/api\n tests ");
  fill("Verify command", "pnpm build");
  fireEvent.click(screen.getByLabelText("Plan"));
  fireEvent.click(screen.getByLabelText("Ship"));
  click("Create Task");
  await screen.findByText("Wave 3");
  expect(body("/teams/t/tasks")).toEqual({
    title: "Release", specMarkdown: "Build it", allowedPaths: ["apps/web", "packages/api", "tests"],
    verifyCommand: "pnpm build", dependsOn: ["Ship", "Plan"],
  });
  emit({ type: "task.updated", teamId: "t", task: { ...task("Release", ["Plan"]), status: "DONE" } });
  expect(screen.queryByText("Wave 3")).toBeNull();
  expect(within(screen.getByText("Wave 1").closest("section")!).getByRole("heading", { name: "Release" })).toBeTruthy();
});

it("updates lifecycle badges live and hands an escalated task to the lead", async () => {
  routes["POST /api/members/m/handoff"] = {
    escalatedMember: member, leadMember: { ...member, id: "lead", role: "LEAD", name: "Lin" }, task: task("Plan"),
  };
  await mount();
  expect(screen.getByText("IDLE")).toBeTruthy();
  emit({ type: "member.state_changed", teamId: "t", memberId: "m", previousState: "IDLE", nextState: "WORKING",
    member: { ...member, lifecycleState: "WORKING" } });
  expect(screen.getByText("WORKING")).toBeTruthy();
  expect(screen.queryByText("IDLE")).toBeNull();
  emit({ type: "member.escalated", teamId: "t", memberId: "m", taskId: "Plan", reason: "Blocked tool", strikeCount: 3 });
  expect(screen.getByRole("alert").textContent).toContain("3 strikes");
  expect(screen.getByText("Blocked tool")).toBeTruthy();
  click("Handoff to T1 Lead");
  await screen.findByText("Lin", { selector: "strong" });
  expect(body("/members/m/handoff")).toEqual({ taskId: "Plan" });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("fits the PTY, routes chunks to its member only, sends keys and wakes idle members", async () => {
  routes["POST /api/members/m/wake"] = { ...member, lifecycleState: "WORKING" };
  routes["POST /api/members/m/input"] = null;
  const socket = await mount();
  click("PTY Terminals");
  await screen.findByLabelText("Prompt for Ada");
  fireEvent(window, new Event("resize"));
  expect(terminal.fit).toHaveBeenCalledTimes(2);
  expect(socket.frames()).toContainEqual({ type: "pty.resize", memberId: "m", cols: 91, rows: 28 });
  emit({ type: "member.pty_data", teamId: "t", memberId: "other", chunk: "wrong" });
  emit({ type: "member.pty_data", teamId: "t", memberId: "m", chunk: "hello\r\n" });
  expect(terminal.write).toHaveBeenCalledExactlyOnceWith("hello\r\n");
  terminal.input!("k");
  expect(socket.frames()).toContainEqual({ type: "pty.input", memberId: "m", data: "k" });
  fill("Prompt for Ada", "resume");
  click("Wake");
  await screen.findByText("WORKING");
  expect(body("/members/m/wake")).toEqual({ message: "resume" });
  fill("Prompt for Ada", "pwd");
  click("Send");
  await waitFor(() => expect(body("/members/m/input")).toEqual({ data: "pwd\r" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Ada" }));
  expect(terminal.dispose).toHaveBeenCalledOnce();
});

it("shows diff status and highlights, merge conflicts, success SHA and cleanup", async () => {
  routes["POST /api/members/m/merge"] = Response.json({ message: "Conflict", conflictFiles: ["src/conflicted"] }, { status: 409 });
  routes["DELETE /api/members/m/worktree"] = null;
  await mount();
  click("Worktree Diff & Merge");
  await screen.findByText("src/a");
  for (const value of ["src/b", "src/c", "A", "M", "D", /feature\/ada → main/, "2 commits ahead"]) {
    expect(screen.getByText(value)).toBeTruthy();
  }
  expect(screen.getByText("+new line").className).toContain("text-green");
  expect(screen.getByText("-old line").className).toContain("text-red");
  expect(screen.getByText("@@ -1 +1 @@").className).toContain("text-cyan");
  fill("Commit message", "Integrate");
  click("Merge to Base Branch");
  await screen.findByText("src/conflicted");
  expect(body("/members/m/merge")).toEqual({ commitMessage: "Integrate" });
  routes["POST /api/members/m/merge"] = { merged: true, commitSha: "abc123" };
  click("Merge to Base Branch");
  await screen.findByText("abc123");
  expect(screen.queryByText("src/conflicted")).toBeNull();
  click("Cleanup Worktree");
  await screen.findByText("Worktree cleaned up.");
  body("/members/m/worktree", "DELETE");
});

it("blocks hop 5, sends hop 4 once, deduplicates live mail and displays lifecycle and webhook details", async () => {
  const sent = { ...message, id: "msg2", content: "Review" };
  routes["POST /api/teams/t/mailbox"] = sent;
  await mount();
  click("Mailbox & Webhooks");
  expect(screen.getByText("4 / 4")).toBeTruthy();
  expect(screen.getByText("WORKING → TOOL_ACTIVE")).toBeTruthy();
  expect(screen.getByText("Boundary violation")).toBeTruthy();
  fill("Content", "Review");
  fill("Task", "Plan");
  fill("Hop count", "5");
  click("Send Message");
  await screen.findByText("Hop count must be between 0 and 4.");
  expect(request.mock.calls.some(([, init]) => init.method === "POST")).toBe(false);
  fill("Hop count", "4");
  click("Send Message");
  await screen.findByText("Review");
  expect(body("/teams/t/mailbox")).toEqual({ fromMemberId: null, toMemberId: "m", content: "Review", taskId: "Plan", hopCount: 4 });
  emit({ type: "mailbox.message", teamId: "t", message: sent });
  emit({ type: "mailbox.message", teamId: "t", message: { ...sent, id: "msg3", content: "Done" } });
  expect(screen.getAllByText("Review")).toHaveLength(1);
  expect(screen.getByText("Done")).toBeTruthy();
  emit({ type: "webhook.received", teamId: "t", memberId: "m", kind: "stop", decision: { action: "allow" }, timestamp });
  expect(screen.getByText("allow")).toBeTruthy();
  expect(screen.getAllByRole("listitem")[0].textContent).toContain("stop");
});

it("starts and kills the selected member and assigns and updates one task", async () => {
  const assigned = { ...task("Plan"), assigneeMemberId: "m" };
  routes["POST /api/members/m/start"] = { member: { ...member, lifecycleState: "READY" } };
  routes["POST /api/members/m/kill"] = { ...member, lifecycleState: "TERMINATED" };
  routes["POST /api/tasks/Plan/assign"] = { task: assigned };
  routes["PATCH /api/tasks/Plan"] = { ...assigned, status: "IN_PROGRESS" };
  await mount();
  click("Start");
  await screen.findByText("READY");
  body("/members/m/start");
  const card = within(screen.getByRole("heading", { name: "Plan" }).closest("article")!);
  fill("Assignee for Plan", "m");
  fireEvent.click(card.getByRole("button", { name: "Assign" }));
  await waitFor(() => expect((card.getByLabelText("Assignee for Plan") as HTMLSelectElement).disabled).toBe(false));
  expect(body("/tasks/Plan/assign")).toEqual({ memberId: "m" });
  fill("Status for Plan", "IN_PROGRESS");
  fireEvent.click(card.getByRole("button", { name: "Set status" }));
  await card.findByText("IN_PROGRESS");
  expect(body("/tasks/Plan", "PATCH")).toEqual({ status: "IN_PROGRESS" });
  click("Kill");
  await screen.findByText("TERMINATED");
  body("/members/m/kill");
});

it("retains newer live member and task data when the initial team snapshot arrives late", async () => {
  let finish!: (response: Response) => void;
  const snapshot = new Promise<Response>(resolve => { finish = resolve; });
  request.mockImplementationOnce(async () => Response.json({ ok: true }))
    .mockImplementationOnce(async () => Response.json([profile]))
    .mockImplementationOnce(async () => Response.json([team]))
    .mockImplementationOnce(() => snapshot);
  render(<App />);
  await screen.findByText("Loading team…");
  act(() => MockSocket.instances[0].open());
  emit({ type: "member.state_changed", teamId: "t", memberId: "m", previousState: "IDLE", nextState: "ESCALATED",
    member: { ...member, lifecycleState: "ESCALATED", lastError: "Verification failed" } });
  emit({ type: "task.updated", teamId: "t", task: { ...task("Plan"), status: "DONE" } });
  expect(screen.getByRole("alert").textContent).toContain("Verification failed");
  finish(Response.json(detail));
  await screen.findByText("Wave 2");
  expect(screen.getByText("ESCALATED")).toBeTruthy();
  expect(screen.getByText("DONE")).toBeTruthy();
  expect(screen.queryByText("IDLE")).toBeNull();
});

it("renders four independent panes and toggles the layout and visible members", async () => {
  const members = ["Ada", "Cal", "Sam", "Leo"].map((name, i) => ({ ...member, name, id: "m" + i }));
  routes["GET /api/teams/t"] = { ...detail, members };
  const socket = await mount();
  click("PTY Terminals");
  await screen.findByLabelText("Prompt for Leo");
  expect(screen.getAllByRole("article")).toHaveLength(4);
  expect(socket.frames().filter(f => f.type === "pty.resize").map(f => f.memberId)).toEqual(["m0", "m1", "m2", "m3"]);
  click("Single column");
  expect(screen.getByRole("button", { name: "Two columns" })).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: "Cal" }));
  expect(screen.getAllByRole("article")).toHaveLength(3);
  emit({ type: "member.pty_data", teamId: "t", memberId: "m1", chunk: "hidden" });
  emit({ type: "member.pty_data", teamId: "t", memberId: "m2", chunk: "visible" });
  expect(terminal.write).toHaveBeenCalledExactlyOnceWith("visible");
});

it("shows the daemon's mailbox error and preserves the unsent draft", async () => {
  routes["POST /api/teams/t/mailbox"] = Response.json({ error: { message: "Recipient unavailable" } }, { status: 400 });
  await mount();
  click("Mailbox & Webhooks");
  fill("Content", "Keep this draft");
  click("Send Message");
  expect((await screen.findByRole("alert")).textContent).toBe("Recipient unavailable");
  expect(screen.getByDisplayValue("Keep this draft")).toBeTruthy();
  expect(screen.queryByText("Keep this draft", { selector: "p" })).toBeNull();
});
