import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { ZodError } from "zod";
import {
  AssignTaskRequestSchema, CreateMemberRequestSchema, CreateProfileRequestSchema,
  CreateTaskRequestSchema, CreateTeamRequestSchema, DEFAULT_DAEMON_PORT,
  MemberHandoffRequestSchema, MemberHandoffResponseSchema, MemberInputRequestSchema,
  MergeWorktreeRequestSchema, SendMailboxMessageRequestSchema, UpdateProfileRequestSchema,
  UpdateTaskRequestSchema, WakeMemberRequestSchema, type LifecycleState, type Task,
  type Team, type TeamMember, type WsEventEnvelope,
} from "@swarm-it/protocol";
import { AdapterRegistry, type AdapterOptions } from "../adapters/index.js";
import { DagScheduler, MailboxHopLimitError, MailboxService } from "../dag/index.js";
import { SwarmDatabase } from "../db/index.js";
import { PathGuard } from "../guards/index.js";
import { CalibrationProbeRunner, type ProbeExecutor } from "../probe/index.js";
import { PtyConflictError, PtySupervisor } from "../pty/index.js";
import { NotFoundError, WebhookEngine } from "../webhook/index.js";
import { WorktreeManager, type GitOptions } from "../worktree/index.js";
import { allowedOrigin, WsHub } from "./ws-hub.js";

export interface DaemonServerOptions {
  dbPath?: string;
  staticDir?: string;
  port?: number;
  adapterOptions?: AdapterOptions;
  gitOptions?: GitOptions;
  probeExecutor?: ProbeExecutor;
  probeTimeoutMs?: number;
  verifyCommandTimeoutMs?: number;
}

type ById = { Params: { id: string } };
type ByTeam = { Params: { teamId: string } };

class RequestError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}

function required<T>(entity: T | null, kind: string): T {
  if (!entity) throw new NotFoundError("Unknown " + kind);
  return entity;
}

export function createDaemonServer(options: DaemonServerOptions = {}) {
  const startTime = Date.now();
  const app = Fastify();
  const db = new SwarmDatabase(options.dbPath);
  const adapters = new AdapterRegistry();
  const pathGuard = new PathGuard();
  const dagScheduler = new DagScheduler(db);
  const mailboxService = new MailboxService(db);
  const worktreeManager = new WorktreeManager(options.gitOptions);
  let port = options.port ?? DEFAULT_DAEMON_PORT;
  const getDaemonUrl = () => "http://127.0.0.1:" + port;
  const emitEvent = (event: WsEventEnvelope) => wsHub.broadcast(event);
  const onStateChanged = (member: TeamMember, previousState: LifecycleState) => emitEvent({
    type: "member.state_changed", teamId: member.teamId, memberId: member.id, member,
    previousState, nextState: member.lifecycleState,
  });
  const webhookEngine = new WebhookEngine({
    db, adapters, pathGuard, dagScheduler, mailboxService, emitEvent,
    gitOptions: options.gitOptions, verifyCommandTimeoutMs: options.verifyCommandTimeoutMs,
  });
  const ptySupervisor = new PtySupervisor({
    db, adapters, getDaemonUrl, adapterOptions: options.adapterOptions, onStateChanged,
    getMemberToken: id => webhookEngine.getToken(id) ?? webhookEngine.issueToken(id),
    onPtyData: (teamId, memberId, chunk) => emitEvent({ type: "member.pty_data", teamId, memberId, chunk }),
  });
  const wsHub = new WsHub(app.server, ptySupervisor);
  const probeRunner = new CalibrationProbeRunner({
    db, adapters, webhookEngine, getDaemonUrl, emitEvent, adapterOptions: options.adapterOptions,
    timeoutMs: options.probeTimeoutMs, probeExecutor: options.probeExecutor,
  });

  app.register(cors, {
    origin: (origin, callback) => callback(null, allowedOrigin(origin)),
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  });
  if (options.staticDir) app.register(fastifyStatic, { root: resolve(options.staticDir) });

  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    let status = error.statusCode ?? 500;
    if (error instanceof ZodError || error instanceof MailboxHopLimitError) status = 400;
    if (error instanceof PtyConflictError || /FOREIGN KEY constraint failed/.test(error.message)) status = 409;
    reply.code(status).send({ message: status >= 500 ? "Internal server error" : error.message });
  });

  const profile = (id: string) => required(db.getProfile(id), "profile");
  const team = (id: string) => required(db.getTeam(id), "team");
  const member = (id: string) => required(db.getMember(id), "member");
  const task = (id: string) => required(db.getTask(id), "task");
  const taskUpdated = (task: Task) => emitEvent({ type: "task.updated", teamId: task.teamId, task });
  function setLead(teamId: string, leadMemberId: string) {
    emitEvent({ type: "team.updated", team: db.updateTeam(teamId, { leadMemberId }) });
  }
  function checkMember(teamId: string, id?: string | null) {
    if (id != null && member(id).teamId !== teamId) throw new RequestError("Member belongs to another team");
  }

  app.get("/api/health", async () => ({ ok: true, version: "0.1.0", uptimeMs: Date.now() - startTime }));
  app.get("/api/profiles", async () => db.listProfiles());
  app.post("/api/profiles", async (req, reply) => {
    const created = db.createProfile(CreateProfileRequestSchema.parse(req.body));
    return reply.code(201).send(created);
  });
  app.patch<ById>("/api/profiles/:id", async req =>
    db.updateProfile(profile(req.params.id).id, UpdateProfileRequestSchema.parse(req.body)));
  app.delete<ById>("/api/profiles/:id", async (req, reply) => {
    if (!db.deleteProfile(req.params.id)) throw new NotFoundError("Unknown profile");
    return reply.code(204).send();
  });
  app.post<ById>("/api/profiles/:id/probe", async req => probeRunner.run(req.params.id));
  app.get<ById>("/api/profiles/:id/scorecard", async req => db.getProfileScorecard(profile(req.params.id).id));

  app.get("/api/teams", async () => db.listTeams());
  app.post("/api/teams", async (req, reply) => {
    const created = db.createTeam(CreateTeamRequestSchema.parse(req.body));
    return reply.code(201).send(created);
  });
  app.get<ById>("/api/teams/:id", async ({ params: { id } }) => ({
    team: team(id), members: db.listMembers(id), tasks: db.listTasks(id),
  }));
  app.delete<ById>("/api/teams/:id", async (req, reply) => {
    const { id } = team(req.params.id);
    for (const worker of db.listMembers(id)) {
      ptySupervisor.forget(worker.id);
      webhookEngine.revokeToken(worker.id);
    }
    db.deleteTeam(id);
    return reply.code(204).send();
  });
  app.get<ByTeam>("/api/teams/:teamId/members", async req => db.listMembers(team(req.params.teamId).id));
  app.post<ByTeam>("/api/teams/:teamId/members", async (req, reply) => {
    const parent = team(req.params.teamId);
    const input = CreateMemberRequestSchema.parse(req.body);
    profile(input.profileId);
    const worker = db.transaction(() => {
      const created = db.createMember(parent.id, input);
      if (!existsSync(join(parent.repoPath, ".git"))) return created;
      const mount = worktreeManager.createWorktree(parent.repoPath, parent.baseBranch, parent.id, created.id);
      return db.updateMember(created.id, mount);
    });
    webhookEngine.issueToken(worker.id);
    if (worker.role === "LEAD" && !parent.leadMemberId) setLead(parent.id, worker.id);
    onStateChanged(worker, worker.lifecycleState);
    return reply.code(201).send(worker);
  });
  app.post<ById>("/api/members/:id/start", async req => ptySupervisor.startMember(member(req.params.id).id));
  app.post<ById>("/api/members/:id/wake", async req =>
    ptySupervisor.wakeMember(member(req.params.id).id, WakeMemberRequestSchema.parse(req.body).message));
  app.post<ById>("/api/members/:id/kill", async req => ptySupervisor.kill(member(req.params.id).id));
  app.post<ById>("/api/members/:id/input", async (req, reply) => {
    ptySupervisor.write(member(req.params.id).id, MemberInputRequestSchema.parse(req.body).data);
    return reply.code(204).send();
  });

  app.post<ById>("/api/members/:id/handoff", async req => {
    const worker = member(req.params.id);
    const { teamId } = worker;
    if (worker.lifecycleState !== "ESCALATED") throw new RequestError("Member is not escalated", 409);
    const { targetMemberId, targetProfileId, taskId } = MemberHandoffRequestSchema.parse(req.body ?? {});
    const target = taskId ? task(taskId) : db.listTasks(teamId).find(t =>
      t.assigneeMemberId === worker.id && ["ESCALATED", "IN_PROGRESS"].includes(t.status));
    if (target && (target.teamId !== teamId || target.assigneeMemberId !== worker.id)) {
      throw new RequestError("Task is not assigned to this member");
    }
    const requested = targetProfileId ? profile(targetProfileId) : undefined;
    let lead = targetMemberId ? member(targetMemberId) : db.listMembers(teamId).find(m =>
      m.id !== worker.id && m.role === "LEAD" && m.lifecycleState !== "TERMINATED" &&
      (!requested || m.profileId === requested.id));
    if (lead && (lead.teamId !== teamId || lead.id === worker.id)) throw new RequestError("Invalid handoff target");
    if (!lead) {
      const selected = requested ?? db.listProfiles().find(p => p.tier === "T1_LEAD") ?? profile(worker.profileId);
      lead = db.createMember(teamId, { role: "LEAD", profileId: selected.id, name: selected.name });
      webhookEngine.issueToken(lead.id);
    }
    const escalatedMember = ptySupervisor.kill(worker.id);
    // A live terminal cannot change its working directory via a database patch.
    if (ptySupervisor.isRunning(lead.id) && lead.worktreePath !== worker.worktreePath) {
      lead = ptySupervisor.kill(lead.id);
    }
    const leadMember = db.updateMember(lead.id, {
      role: "LEAD", worktreePath: worker.worktreePath, branchName: worker.branchName,
      strikeCount: 0, toolErrorCount: 0, continuationCount: 0, lastErrorToolName: null, lastError: null,
      lifecycleState: ptySupervisor.isRunning(lead.id) ? lead.lifecycleState : "SPAWNING",
    });
    const finalizedEscalated = db.updateMember(escalatedMember.id, { worktreePath: null, branchName: null });
    if (team(teamId).leadMemberId !== lead.id) setLead(teamId, lead.id);
    onStateChanged(leadMember, lead.lifecycleState);
    const assigned = target ? db.updateTask(target.id, { assigneeMemberId: lead.id, status: "IN_PROGRESS" }) : null;
    if (assigned) taskUpdated(assigned);
    return MemberHandoffResponseSchema.parse({ escalatedMember: finalizedEscalated, leadMember, task: assigned });
  });

  function saveTask(save: () => Task, resolveReady: boolean) {
    const { saved, ready } = db.transaction(() => {
      const saved = save();
      if (dagScheduler.detectCycle(db.listTasks(saved.teamId))) throw new RequestError("Task dependency cycle");
      const ready = resolveReady ? dagScheduler.resolveReadyTasks(saved.teamId) : [];
      return { saved: ready.find(t => t.id === saved.id) ?? saved, ready };
    });
    taskUpdated(saved);
    for (const next of ready) if (next.id !== saved.id) taskUpdated(next);
    return saved;
  }
  app.get<ByTeam>("/api/teams/:teamId/tasks", async req => db.listTasks(team(req.params.teamId).id));
  app.post<ByTeam>("/api/teams/:teamId/tasks", async (req, reply) => {
    const { id } = team(req.params.teamId);
    const input = CreateTaskRequestSchema.parse(req.body);
    checkMember(id, input.assigneeMemberId);
    const created = saveTask(() => db.createTask(id, input), true);
    return reply.code(201).send(created);
  });
  app.patch<ById>("/api/tasks/:id", async req => {
    const current = task(req.params.id);
    const patch = UpdateTaskRequestSchema.parse(req.body);
    const effectiveAssigneeId = patch.assigneeMemberId !== undefined ? patch.assigneeMemberId : current.assigneeMemberId;
    const allowedPaths = patch.allowedPaths ?? current.allowedPaths;
    const verifyCommand = patch.verifyCommand !== undefined ? patch.verifyCommand : current.verifyCommand;
    checkMember(current.teamId, effectiveAssigneeId);
    if (effectiveAssigneeId != null && (allowedPaths.length > 0 || Boolean(verifyCommand?.trim()))) {
      const assignee = member(effectiveAssigneeId);
      if (assignee.role === "SCOUT" || profile(assignee.profileId).tier === "T3_SCOUT") {
        throw new RequestError("Scouts cannot be assigned write tasks");
      }
    }
    return saveTask(() => db.updateTask(current.id, patch), patch.status === "DONE");
  });
  app.post<ById>("/api/tasks/:id/assign", async req => {
    const current = task(req.params.id);
    const { memberId } = AssignTaskRequestSchema.parse(req.body);
    checkMember(current.teamId, memberId);
    if (!["PENDING", "READY"].includes(current.status)) throw new RequestError("Task is not assignable", 409);
    let assigned: Task;
    try {
      assigned = dagScheduler.assignTask(current.id, memberId);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Scouts cannot")) throw new RequestError(error.message);
      throw error;
    }
    taskUpdated(assigned);
    return assigned;
  });

  app.get<ByTeam>("/api/teams/:teamId/mailbox", async req => mailboxService.listMessages(team(req.params.teamId).id));
  app.post<ByTeam>("/api/teams/:teamId/mailbox", async (req, reply) => {
    const { id } = team(req.params.teamId);
    const input = SendMailboxMessageRequestSchema.parse(req.body);
    checkMember(id, input.fromMemberId);
    checkMember(id, input.toMemberId);
    if (input.taskId != null && task(input.taskId).teamId !== id) throw new RequestError("Task belongs to another team");
    const message = mailboxService.sendMessage(id, input);
    emitEvent({ type: "mailbox.message", teamId: id, message });
    return reply.code(201).send(message);
  });

  function mounted(id: string) {
    const worker = member(id);
    if (!worker.worktreePath) throw new RequestError("Member has no worktree");
    return { worker, parent: team(worker.teamId), path: worker.worktreePath };
  }
  function cleanup(parent: Team, worker: TeamMember, path: string) {
    if (resolve(path) === resolve(parent.repoPath)) throw new RequestError("Cannot remove the base repository");
    worktreeManager.removeWorktree(parent.repoPath, path, worker.branchName ?? undefined);
    db.updateMember(worker.id, { worktreePath: null, branchName: null });
  }
  app.get<ById>("/api/members/:id/diff", async req => {
    const { worker, parent, path } = mounted(req.params.id);
    return worktreeManager.getDiff(parent.repoPath, path, parent.baseBranch, worker.id);
  });
  app.post<ById>("/api/members/:id/merge", async req => {
    const { worker, parent, path } = mounted(req.params.id);
    if (!worker.branchName) throw new RequestError("Member has no branch");
    const input = MergeWorktreeRequestSchema.parse(req.body ?? {});
    const result = worktreeManager.mergeWorktree(
      parent.repoPath, path, worker.branchName, parent.baseBranch, input.commitMessage,
    );
    if (input.cleanup && result.merged) cleanup(parent, worker, path);
    return result;
  });
  app.delete<ById>("/api/members/:id/worktree", async (req, reply) => {
    const { worker, parent, path } = mounted(req.params.id);
    cleanup(parent, worker, path);
    return reply.code(204).send();
  });
  app.post<{ Params: { memberId: string } }>("/api/webhooks/lifecycle/:memberId", async req =>
    webhookEngine.handleWebhook(req.params.memberId, req.headers.authorization, req.body));
  app.get<ByTeam>("/api/teams/:teamId/events", async req => db.listLifecycleEvents(team(req.params.teamId).id));

  app.addHook("preClose", async () => wsHub.close());
  app.addHook("onClose", async () => {
    try {
      ptySupervisor.killAll();
    } finally {
      db.close();
    }
  });
  async function start(requestedPort = port) {
    const address = await app.listen({ port: requestedPort, host: "127.0.0.1" });
    port = Number(new URL(address).port);
    return port;
  }
  return {
    app, db, adapters, pathGuard, dagScheduler, mailboxService, worktreeManager,
    ptySupervisor, webhookEngine, probeRunner, wsHub, start, stop: () => app.close(),
  };
}

export type DaemonServer = ReturnType<typeof createDaemonServer>;
