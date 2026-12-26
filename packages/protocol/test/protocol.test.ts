import { describe, expect, it } from "vitest";
import * as protocol from "../src/index.js";

const timestamp = "2026-12-26T02:00:00Z";
const timestamps = { createdAt: timestamp, updatedAt: timestamp };
const teamId = "team-1";
const memberId = "member-1";
const profileId = "profile-1";

const report = {
  profileId,
  status: "VERIFIED",
  steps: { readOk: true, editOk: true, hookOk: true },
  firstTokenLatencyMs: 120,
  totalDurationMs: 350,
  error: null,
  recommendedTier: "T2_BUILDER",
  probedAt: timestamp,
} satisfies protocol.ProbeReport;

const profileRequest = {
  name: "Builder",
  cliType: "codex",
  binaryPath: "/bin/codex",
  tier: "T2_BUILDER",
} satisfies protocol.CreateProfileRequest;

const profile = {
  ...profileRequest,
  id: profileId,
  args: ["--verbose"],
  env: { LANG: "C" },
  probeStatus: "VERIFIED",
  passRate: 0.75,
  lastProbedAt: timestamp,
  probeDetails: report,
  ...timestamps,
} satisfies protocol.AgentProfile;

const team = {
  id: teamId,
  name: "Protocol",
  repoPath: "/repo",
  baseBranch: "main",
  status: "ACTIVE",
  leadMemberId: null,
  ...timestamps,
} satisfies protocol.Team;

const member = {
  id: memberId,
  teamId,
  profileId,
  name: "Builder",
  role: "BUILDER",
  lifecycleState: "READY",
  strikeCount: 0,
  continuationCount: 0,
  maxContinuationTurns: 1,
  toolErrorCount: 0,
  ...timestamps,
} satisfies protocol.TeamMember;

const taskRequest = {
  title: "Check the protocol",
  specMarkdown: "Run tests",
  allowedPaths: ["packages/protocol"],
  verifyCommand: "pnpm test",
  dependsOn: ["task-0"],
  assigneeMemberId: memberId,
} satisfies protocol.CreateTaskRequest;

const task = {
  ...taskRequest,
  id: "task-1",
  teamId,
  status: "IN_PROGRESS",
  resultSummary: null,
  ...timestamps,
} satisfies protocol.Task;

const mailRequest = {
  fromMemberId: null,
  toMemberId: memberId,
  taskId: task.id,
  content: "Please verify",
} satisfies protocol.SendMailboxMessageRequest;

const message = {
  ...mailRequest,
  id: "message-1",
  teamId,
  hopCount: 0,
  deliveredAt: null,
  createdAt: timestamp,
} satisfies protocol.MailboxMessage;

describe("protocol constants and enums", () => {
  it("sets the mailbox limit, continuation default and daemon port", () => {
    expect(protocol.MAX_MAILBOX_HOPS).toBe(4);
    expect(protocol.DEFAULT_MAX_CONTINUATION_TURNS).toBe(20);
    expect(protocol.DEFAULT_DAEMON_PORT).toBe(4318);
  });

  const enums = [
    [protocol.LifecycleStateSchema, [
      "SPAWNING", "READY", "WORKING", "TOOL_ACTIVE", "VERIFYING_STOP",
      "IDLE", "ESCALATED", "CRASHED", "TERMINATED",
    ], "RUNNING"],
    [protocol.CliTypeSchema, ["codex", "agy", "pi"], "claude-code"],
    [protocol.CapabilityTierSchema, ["T1_LEAD", "T2_BUILDER", "T3_SCOUT"], "T4"],
    [protocol.ProbeStatusSchema, ["UNPROBED", "VERIFIED", "TOOL_UNSTABLE", "HOOK_BROKEN"], "FAILED"],
    [protocol.TeamStatusSchema, ["CREATED", "ACTIVE", "PAUSED", "COMPLETED", "ARCHIVED"], "DONE"],
    [protocol.MemberRoleSchema, ["LEAD", "BUILDER", "SCOUT"], "ADMIN"],
    [protocol.TaskStatusSchema, [
      "PENDING", "READY", "IN_PROGRESS", "VERIFYING", "DONE", "FAILED", "ESCALATED",
    ], "COMPLETED"],
    [protocol.WebhookDecisionActionSchema, ["allow", "block", "deny", "continue"], "accept"],
    [protocol.NormalizedHookEventKindSchema, [
      "session_start", "turn_start", "pre_tool_use", "post_tool_use", "stop", "session_end", "interrupt",
    ], "turn_end"],
  ] as const;

  for (const [schema, values, invalid] of enums) {
    it(`accepts exactly the enum values starting with ${values[0]}`, () => {
      expect(schema.options).toEqual(values);
      for (const value of values) expect(schema.parse(value)).toBe(value);
      expect(schema.safeParse(invalid).success).toBe(false);
    });
  }
});

describe("mailbox hop limit", () => {
  it.each([0, 1, 2, 3, 4])("accepts %i hops in messages and requests", (hopCount) => {
    const request = { ...mailRequest, hopCount };
    const record = { ...message, hopCount };
    expect(protocol.SendMailboxMessageRequestSchema.parse(request)).toEqual(request);
    expect(protocol.MailboxMessageSchema.parse(record)).toEqual(record);
  });

  it.each([5, -1, 1.5])("rejects %s hops in messages and requests", (hopCount) => {
    expect(protocol.SendMailboxMessageRequestSchema.safeParse({ ...mailRequest, hopCount }).success).toBe(false);
    expect(protocol.MailboxMessageSchema.safeParse({ ...message, hopCount }).success).toBe(false);
  });

  it("requires hopCount only on stored messages", () => {
    expect(protocol.SendMailboxMessageRequestSchema.parse(mailRequest)).toEqual(mailRequest);
    expect(protocol.MailboxMessageSchema.safeParse({ ...message, hopCount: undefined }).success).toBe(false);
  });
});

describe("team members", () => {
  const schema = protocol.TeamMemberSchema;

  it("preserves session and worktree information and permits omitted error fields", () => {
    expect(schema.parse(member)).toEqual(member);
    const active = {
      ...member,
      worktreePath: "/worktree",
      branchName: "feature",
      nativeSessionId: "session",
      transcriptPath: "/log",
      pid: 123,
      lastError: "command failed",
      lastErrorToolName: "shell",
    };
    expect(schema.parse(active)).toEqual(active);
    expect(schema.parse({ ...member, lastErrorToolName: null }).lastErrorToolName).toBeNull();
    expect(schema.safeParse({ ...member, lastErrorToolName: 0 }).success).toBe(false);
  });

  it.each([
    ["strikeCount", 0],
    ["continuationCount", 0],
    ["maxContinuationTurns", 1],
    ["toolErrorCount", 0],
  ] as const)("validates the lower bound and integer requirement for %s", (field, min) => {
    expect(schema.parse({ ...member, [field]: min })[field]).toBe(min);
    for (const value of [min - 1, min + 0.5, undefined]) {
      expect(schema.safeParse({ ...member, [field]: value }).success).toBe(false);
    }
  });
});

describe("entities", () => {
  it("checks all probe steps and allows unavailable probe metrics", () => {
    expect(protocol.ProbeStepsSchema.parse(report.steps)).toEqual(report.steps);
    const schema = protocol.ProbeReportSchema;
    expect(schema.parse(report)).toEqual(report);
    const failed = { ...report, status: "HOOK_BROKEN", firstTokenLatencyMs: null, recommendedTier: null };
    expect(schema.parse(failed)).toEqual(failed);
    expect(schema.safeParse({ ...report, steps: { readOk: true, editOk: true } }).success).toBe(false);
    expect(schema.safeParse({ ...report, recommendedTier: "LEAD" }).success).toBe(false);
  });

  it("checks the environment and nested report on profiles", () => {
    const schema = protocol.AgentProfileSchema;
    expect(schema.parse(profile)).toEqual(profile);
    expect(schema.parse({ ...profile, probeDetails: null }).probeDetails).toBeNull();
    expect(schema.safeParse({ ...profile, env: { DEBUG: true } }).success).toBe(false);
    expect(schema.safeParse({ ...profile, probeDetails: { ...report, steps: null } }).success).toBe(false);
  });

  it("validates team status and nullable leadership", () => {
    expect(protocol.TeamSchema.parse(team)).toEqual(team);
    expect(protocol.TeamSchema.safeParse({ ...team, status: "READY" }).success).toBe(false);
  });

  it("requires string arrays on stored tasks", () => {
    expect(protocol.TaskSchema.parse(task)).toEqual(task);
    expect(protocol.TaskSchema.safeParse({ ...task, dependsOn: [1] }).success).toBe(false);
    expect(protocol.TaskSchema.safeParse({ ...task, allowedPaths: undefined }).success).toBe(false);
  });

  it("checks scorecard metrics", () => {
    const scorecard = {
      profileId,
      totalTasks: 4,
      completedTasks: 3,
      firstPassCount: 2,
      firstPassRate: 0.5,
      boundaryViolations: 0,
      escalationCount: 1,
      avgDurationMs: 150.5,
    };
    expect(protocol.ProfileScorecardSchema.parse(scorecard)).toEqual(scorecard);
    expect(protocol.ProfileScorecardSchema.safeParse({ ...scorecard, firstPassRate: "50%" }).success).toBe(false);
  });

  it("validates file changes inside worktree diffs", () => {
    const change = { path: "index.ts", status: "M" };
    const diff = {
      memberId,
      branchName: "feature",
      baseBranch: "main",
      files: [change],
      unifiedDiff: "+export {};",
      aheadCommits: 1,
    };
    expect(protocol.WorktreeFileChangeSchema.parse(change)).toEqual(change);
    expect(protocol.WorktreeDiffSchema.parse(diff)).toEqual(diff);
    expect(protocol.WorktreeDiffSchema.safeParse({ ...diff, files: [{ path: "index.ts" }] }).success).toBe(false);
  });

  it("checks lifecycle transitions and the recorded decision", () => {
    const event = {
      id: "event-1",
      teamId,
      memberId,
      eventKind: "stop",
      stateBefore: "WORKING",
      stateAfter: "VERIFYING_STOP",
      decisionAction: "continue",
      durationMs: null,
      boundaryViolation: false,
      createdAt: timestamp,
    };
    const schema = protocol.LifecycleEventRecordSchema;
    expect(schema.parse(event)).toEqual(event);
    expect(schema.safeParse({ ...event, decisionAction: "reject" }).success).toBe(false);
    expect(schema.safeParse({ ...event, stateBefore: "ACTIVE" }).success).toBe(false);
    expect(schema.safeParse({ ...event, stateAfter: "ACTIVE" }).success).toBe(false);
  });
});

describe("webhooks", () => {
  it("accepts arbitrary values in a raw payload record", () => {
    const request = { cliType: "agy", rawPayload: { nested: [1, false, null, { id: 2 }] } };
    const schema = protocol.WebhookRequestSchema;
    expect(schema.parse(request)).toEqual(request);
    expect(schema.safeParse({ ...request, rawPayload: [] }).success).toBe(false);
    expect(schema.safeParse({ ...request, cliType: "unknown" }).success).toBe(false);
  });

  it.each(["allow", "block", "deny", "continue"])("accepts the %s decision", (action) => {
    const decision = { action, reason: "policy", injectMessage: "Check the tests" };
    expect(protocol.WebhookDecisionSchema.parse(decision)).toEqual(decision);
    expect(protocol.WebhookDecisionSchema.parse({ action })).toEqual({ action });
  });

  it("rejects unknown decisions", () => {
    expect(protocol.WebhookDecisionSchema.safeParse({ action: "skip" }).success).toBe(false);
  });

  const schema = protocol.NormalizedHookEventSchema;
  const common = { cliType: "pi", nativeSessionId: "session", rawEventName: "raw" } as const;
  const tool = {
    ...common,
    toolName: "read",
    toolInput: { path: "index.ts", options: { lines: 3 } },
    toolUseId: "use-1",
    cwd: "/repo/src",
    workspaceCwd: "/repo",
  };
  const events = [
    { ...common, kind: "session_start", transcriptPath: "/log", cwd: "/repo", model: "model" },
    { ...common, kind: "turn_start", prompt: "Test", turnId: "turn", invocationNum: 2 },
    { ...tool, kind: "pre_tool_use", reviewOnly: true },
    { ...tool, kind: "post_tool_use", toolResponse: [null, { ok: false }], error: "failed" },
    {
      ...common,
      kind: "stop",
      transcriptPath: "/log",
      lastAssistantMessage: "done",
      stopHookActive: true,
      terminationReason: "limit",
      continuationActive: false,
      error: "timeout",
      turnId: "turn",
    },
    { ...common, kind: "session_end", reason: "exit" },
    { ...common, kind: "interrupt", reason: "cancelled" },
  ] satisfies protocol.NormalizedHookEvent[];

  it.each(events)("preserves $kind fields and requires cliType", (event) => {
    expect(schema.parse(event)).toEqual(event);
    expect(schema.safeParse({ ...event, cliType: undefined }).success).toBe(false);
  });

  it.each(["session_start", "turn_start", "stop", "session_end", "interrupt"])(
    "allows a minimal %s hook",
    (kind) => {
      const event = { kind, cliType: "codex" };
      expect(schema.parse(event)).toEqual(event);
    },
  );

  it.each(["pre_tool_use", "post_tool_use"])("requires tool name and input for %s", (kind) => {
    const event = { kind, cliType: "agy", toolName: "edit", toolInput: {} };
    expect(schema.parse(event)).toEqual(event);
    expect(schema.safeParse({ ...event, toolName: undefined }).success).toBe(false);
    expect(schema.safeParse({ ...event, toolInput: undefined }).success).toBe(false);
    expect(schema.safeParse({ ...event, toolInput: [] }).success).toBe(false);
  });

  it("preserves false reviewOnly and rejects non-booleans", () => {
    const event = { ...tool, kind: "pre_tool_use", reviewOnly: false };
    expect(schema.parse(event)).toEqual(event);
    for (const reviewOnly of ["false", 1, null]) {
      expect(schema.safeParse({ ...event, reviewOnly }).success).toBe(false);
    }
  });

  it("rejects unknown hook kinds", () => {
    expect(schema.safeParse({ ...common, kind: "turn_end" }).success).toBe(false);
  });
});

describe("WebSocket server events", () => {
  const schema = protocol.WsEventEnvelopeSchema;
  const webhook = {
    type: "webhook.received",
    teamId,
    memberId,
    kind: "pre_tool_use",
    decision: { action: "allow" },
    timestamp,
  } satisfies protocol.WsEventEnvelope;

  const events = [
    {
      type: "member.state_changed",
      teamId,
      memberId,
      previousState: "SPAWNING",
      nextState: "READY",
      member,
    },
    { type: "member.pty_data", teamId, memberId, chunk: "\u001b[32mready" },
    { type: "member.escalated", teamId, memberId, taskId: null, reason: "limit", strikeCount: 3 },
    { type: "task.updated", teamId, task },
    { type: "mailbox.message", teamId, message },
    { type: "team.updated", team },
    { type: "probe.updated", profileId, report, profile },
    webhook,
  ] satisfies protocol.WsEventEnvelope[];

  it.each(events)("parses $type and rejects an empty payload", (event) => {
    expect(schema.parse(event)).toEqual(event);
    expect(schema.safeParse({ type: event.type }).success).toBe(false);
  });

  it("rejects unknown types, invalid nested messages and invalid hook metadata", () => {
    expect(schema.safeParse({ type: "unknown" }).success).toBe(false);
    const invalidMail = { type: "mailbox.message", teamId, message: { ...message, hopCount: 5 } };
    expect(schema.safeParse(invalidMail).success).toBe(false);
    expect(schema.safeParse({ ...webhook, kind: "start" }).success).toBe(false);
    expect(schema.safeParse({ ...webhook, decision: { action: "reject" } }).success).toBe(false);
  });
});

describe("WebSocket client messages", () => {
  const schema = protocol.WsClientMessageSchema;
  const resize = { type: "pty.resize", memberId, cols: 80, rows: 24 } satisfies protocol.WsClientMessage;
  const messages = [
    { type: "subscribe", teamId },
    { type: "subscribe" },
    { type: "unsubscribe", teamId },
    { type: "unsubscribe" },
    { type: "pty.input", memberId, data: "\r" },
    resize,
    { type: "ping" },
  ] satisfies protocol.WsClientMessage[];

  it.each(messages)("parses $type", (message) => {
    expect(schema.parse(message)).toEqual(message);
  });

  it.each(["cols", "rows"])("requires positive integer %s", (field) => {
    const smallest = { ...resize, [field]: 1 };
    expect(schema.parse(smallest)).toEqual(smallest);
    for (const value of [0, -1, 1.5, undefined]) {
      expect(schema.safeParse({ ...resize, [field]: value }).success).toBe(false);
    }
  });

  it.each([
    { type: "subscribe", teamId: null },
    { type: "unsubscribe", teamId: 1 },
    { type: "pty.input", memberId },
    { type: "pty.input", data: "x" },
    { type: "pong" },
  ])("rejects invalid $type messages", (message) => {
    expect(schema.safeParse(message).success).toBe(false);
  });
});

describe("REST DTOs", () => {
  it("requires a profile identity, CLI, executable and tier on creation", () => {
    const create = protocol.CreateProfileRequestSchema;
    const update = protocol.UpdateProfileRequestSchema;
    const full = { ...profileRequest, args: ["--verbose"], env: { LANG: "C" } };
    expect(create.parse(profileRequest)).toEqual(profileRequest);
    expect(create.parse(full)).toEqual(full);
    expect(update.parse({})).toEqual({});
    expect(update.parse({ tier: "T1_LEAD" })).toEqual({ tier: "T1_LEAD" });
    for (const key of Object.keys(profileRequest)) {
      expect(create.safeParse({ ...profileRequest, [key]: undefined }).success).toBe(false);
    }
    for (const invalid of [
      { name: "" }, { binaryPath: "" }, { cliType: "unknown" },
      { tier: "SCOUT" }, { args: [1] }, { env: { LANG: false } },
    ]) {
      expect(create.safeParse({ ...profileRequest, ...invalid }).success).toBe(false);
      expect(update.safeParse(invalid).success).toBe(false);
    }
  });

  it("requires a team name and repository path with an optional branch", () => {
    const schema = protocol.CreateTeamRequestSchema;
    const request = { name: team.name, repoPath: team.repoPath };
    expect(schema.parse(request)).toEqual(request);
    expect(schema.parse({ ...request, baseBranch: "dev" }).baseBranch).toBe("dev");
    expect(schema.safeParse({ ...request, name: "" }).success).toBe(false);
    expect(schema.safeParse({ ...request, repoPath: "" }).success).toBe(false);
  });

  it("validates member identity, role and optional turn limit", () => {
    const schema = protocol.CreateMemberRequestSchema;
    const request = { profileId, name: member.name, role: member.role };
    expect(schema.parse(request)).toEqual(request);
    expect(schema.parse({ ...request, maxContinuationTurns: 1 }).maxContinuationTurns).toBe(1);
    for (const invalid of [
      { name: "" }, { profileId: "" }, { role: "ADMIN" },
      { maxContinuationTurns: 0 }, { maxContinuationTurns: 1.5 },
    ]) {
      expect(schema.safeParse({ ...request, ...invalid }).success).toBe(false);
    }
  });

  it("requires a nonempty wake message and accepts empty terminal input", () => {
    const wake = protocol.WakeMemberRequestSchema;
    const input = protocol.MemberInputRequestSchema;
    expect(wake.parse({ message: "go" })).toEqual({ message: "go" });
    expect(wake.safeParse({ message: "" }).success).toBe(false);
    expect(input.parse({ data: "" })).toEqual({ data: "" });
    expect(input.safeParse({ data: null }).success).toBe(false);
  });

  it("requires title and spec on creation and supports partial task updates", () => {
    const create = protocol.CreateTaskRequestSchema;
    const update = protocol.UpdateTaskRequestSchema;
    const minimal = { title: "Test", specMarkdown: "" };
    expect(create.parse(minimal)).toEqual(minimal);
    expect(create.parse(taskRequest)).toEqual(taskRequest);
    expect(create.safeParse({ title: "Test" }).success).toBe(false);
    expect(update.parse({})).toEqual({});
    const patch = { status: "DONE", resultSummary: "passed" };
    expect(update.parse(patch)).toEqual(patch);
    const cleared = { verifyCommand: null, assigneeMemberId: null, resultSummary: null };
    expect(update.parse(cleared)).toEqual(cleared);
    expect(update.safeParse({ status: "COMPLETED" }).success).toBe(false);
    for (const invalid of [{ title: "" }, { allowedPaths: [1] }, { dependsOn: null }]) {
      expect(create.safeParse({ ...minimal, ...invalid }).success).toBe(false);
      expect(update.safeParse(invalid).success).toBe(false);
    }
  });

  it("requires a member ID for assignment", () => {
    const schema = protocol.AssignTaskRequestSchema;
    expect(schema.parse({ memberId })).toEqual({ memberId });
    expect(schema.safeParse({ memberId: "" }).success).toBe(false);
  });

  it("requires only a recipient and content to send a message", () => {
    const schema = protocol.SendMailboxMessageRequestSchema;
    const request = { toMemberId: memberId, content: "hello" };
    expect(schema.parse(request)).toEqual(request);
    expect(schema.safeParse({ ...request, toMemberId: "" }).success).toBe(false);
    expect(schema.safeParse({ ...request, content: "" }).success).toBe(false);
  });

  it("handles optional merge messages, cleanup, baseBranch, success and conflict responses", () => {
    const request = protocol.MergeWorktreeRequestSchema;
    const response = protocol.MergeWorktreeResponseSchema;
    expect(request.parse({})).toEqual({});
    expect(request.parse({ commitMessage: "Merge", cleanup: true })).toEqual({
      commitMessage: "Merge",
      cleanup: true,
    });
    expect(request.safeParse({ commitMessage: null }).success).toBe(false);
    expect(request.safeParse({ cleanup: "yes" }).success).toBe(false);
    const merged = { merged: true, baseBranch: "main", commitSha: "abc123" };
    const conflict = { merged: false, conflictFiles: ["index.ts"], message: "Conflict" };
    expect(response.parse(merged)).toEqual(merged);
    expect(response.parse(conflict)).toEqual(conflict);
    expect(response.safeParse({}).success).toBe(false);
    expect(response.safeParse({ ...merged, baseBranch: 123 }).success).toBe(false);
    expect(response.safeParse({ ...conflict, conflictFiles: [42] }).success).toBe(false);
  });

  it("validates TeamDetailResponseSchema", () => {
    const schema = protocol.TeamDetailResponseSchema;
    const detail = { team, members: [member], tasks: [task] };
    expect(schema.parse(detail)).toEqual(detail);
    expect(schema.parse({ team, members: [], tasks: [] })).toEqual({ team, members: [], tasks: [] });
    expect(schema.safeParse({ team, members: [{}], tasks: [] }).success).toBe(false);
    expect(schema.safeParse({ members: [], tasks: [] }).success).toBe(false);
  });

  it("validates MemberHandoffRequestSchema and MemberHandoffResponseSchema", () => {
    const req = protocol.MemberHandoffRequestSchema;
    const res = protocol.MemberHandoffResponseSchema;
    expect(req.parse({})).toEqual({});
    const fullReq = { targetProfileId: profileId, targetMemberId: memberId, taskId: task.id };
    expect(req.parse(fullReq)).toEqual(fullReq);
    for (const invalid of [{ targetProfileId: "" }, { targetMemberId: "" }, { taskId: "" }]) {
      expect(req.safeParse(invalid).success).toBe(false);
    }

    const withTask = { escalatedMember: member, leadMember: member, task };
    const withoutTask = { escalatedMember: member, leadMember: member, task: null };
    expect(res.parse(withTask)).toEqual(withTask);
    expect(res.parse(withoutTask)).toEqual(withoutTask);
    expect(res.safeParse({ escalatedMember: member, leadMember: member }).success).toBe(false);
    expect(res.safeParse({ ...withoutTask, leadMember: null }).success).toBe(false);
  });

  it("checks the health response", () => {
    const health = { ok: true, version: "0.1.0", uptimeMs: 1000 };
    expect(protocol.HealthResponseSchema.parse(health)).toEqual(health);
    expect(protocol.HealthResponseSchema.safeParse({ ...health, uptimeMs: "1s" }).success).toBe(false);
  });
});
