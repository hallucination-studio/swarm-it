import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import type { spawn } from "node-pty";
import { ZodError } from "zod";
import {
  AdjudicateNodeRequestSchema,
  AdjudicateNodeResponseSchema,
  ApplyRunResultResponseSchema,
  CalibrateRouterRequestSchema,
  CalibrateRouterResponseSchema,
  CreateFalsificationRequestSchema,
  CreateRunRequestSchema,
  CreateRunResponseSchema,
  DEFAULT_DAEMON_PORT,
  DeliverNodeRequestSchema,
  DeliverNodeResponseSchema,
  EscalateNodeRequestSchema,
  EscalateNodeResponseSchema,
  FalsificationEntrySchema,
  FissionNodeRequestSchema,
  FissionNodeResponseSchema,
  HealthResponseSchema,
  MemberInputRequestSchema,
  MemberOutputResponseSchema,
  RouterProfilesResponseSchema,
  RunDetailResponseSchema,
  RunDiffResponseSchema,
  RunListResponseSchema,
  SubmitProposalRequestSchema,
  SubmitProposalResponseSchema,
  type CliType,
  type MemberStatus,
  type RunMember,
  type TeamRun,
  type WsEventEnvelope,
} from "@swarm-it/protocol";
import { AdapterRegistry, type AdapterOptions } from "../adapters/index.js";
import { SwarmDatabase } from "../db/index.js";
import { FrontierScheduler } from "../frontier/index.js";
import { PtyConflictError, PtySupervisor } from "../pty/index.js";
import {
  assertAllowedCliModel,
  assertAllowedProfiles,
  calibrateRouterProfiles,
  discoverLocalProfiles,
  resolveSafeAgyModel,
} from "../router/index.js";
import { NotFoundError, RequestError, WebhookEngine } from "../webhook/index.js";
import { WorktreeManager, type GitOptions } from "../worktree/index.js";
import { allowedOrigin, WsHub } from "./ws-hub.js";

export interface DaemonServerOptions {
  dbPath?: string;
  staticDir?: string;
  enableRootFallbackPage?: boolean;
  port?: number;
  adapterOptions?: AdapterOptions;
  gitOptions?: GitOptions;
  ingestToken?: string;
  oracleTimeoutMs?: number;
  pulseTimeoutMs?: number;
  orQuorumGraceMs?: number;
  hedgeDelayMs?: number;
  binaryResolver?: (cliType: CliType) => string | null;
  ptySpawn?: typeof spawn;
}

type ById = { Params: { id: string } };
type ByRunAndNode = { Params: { id: string; nodeId: string } };

const ACTIVE_MEMBER_STATUSES = new Set<MemberStatus>(["SPAWNING", "ACTIVE", "TOOL_ACTIVE", "WAITING"]);

const ROOT_FALLBACK_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>swarm-it frontier daemon</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 2rem auto; max-width: 680px; padding: 0 1rem; color: #0f172a; line-height: 1.5; }
    code { background: #f1f5f9; padding: 0.15rem 0.4rem; border-radius: 4px; font-size: 0.9em; }
    pre { background: #0f172a; color: #e2e8f0; padding: 1rem; border-radius: 8px; overflow-x: auto; }
    .badge { display: inline-block; background: #dcfce7; color: #166534; padding: 0.2rem 0.6rem; border-radius: 999px; font-weight: 600; font-size: 0.85rem; }
  </style>
</head>
<body>
  <span class="badge">Daemon Ready</span>
  <h1>swarm-it AND-OR Frontier Engine</h1>
  <p>The daemon API and WebSocket hub are running, but the Web UI bundle (<code>apps/web/dist</code>) has not been built or mounted via <code>--static-dir</code>.</p>
  <pre>pnpm --filter @swarm-it/web build</pre>
  <p>Inspect API endpoints directly: <a href="/api/health">/api/health</a> · <a href="/api/runs">/api/runs</a></p>
</body>
</html>
`;

function defaultResolveBinary(cliType: CliType): string | null {
  if (cliType === "generic") return null;
  if (cliType === "dsh" && process.env.DSH_BIN?.trim()) {
    try {
      accessSync(process.env.DSH_BIN.trim(), constants.X_OK);
      return process.env.DSH_BIN.trim();
    } catch {
      // Fall through to PATH scan.
    }
  }
  const pathEnv = process.env.PATH ?? "";
  const extraDirs = [
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of [...pathEnv.split(delimiter), ...extraDirs]) {
    if (!dir) continue;
    const candidate = join(dir, cliType);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning PATH entries.
    }
  }
  return null;
}

function required<T>(entity: T | null, kind: string): T {
  if (!entity) throw new NotFoundError("Unknown " + kind);
  return entity;
}

export function createDaemonServer(options: DaemonServerOptions = {}) {
  const startTime = Date.now();
  const app = Fastify();
  const db = new SwarmDatabase(options.dbPath);
  db.reconcileStaleProcesses();

  const adapters = new AdapterRegistry();
  const worktreeManager = new WorktreeManager(options.gitOptions);
  let port = options.port ?? DEFAULT_DAEMON_PORT;
  const getDaemonUrl = () => "http://127.0.0.1:" + port;
  const emitEvent = (event: WsEventEnvelope): void => wsHub.broadcast(event);
  const resolveBinary = options.binaryResolver ?? defaultResolveBinary;

  function defaultLaunchArgs(cliType: CliType, memberId: string, _sessionContext?: string): string[] | undefined {
    const member = db.getMember(memberId);
    assertAllowedCliModel(cliType, member?.model);
    if (options.binaryResolver !== undefined) return undefined;
    switch (cliType) {
      case "codex": {
        const effort = member?.effort ?? "high";
        return [
          "exec",
          ...(member?.model ? ["-m", member.model] : []),
          "-c",
          `model_reasoning_effort="${effort}"`,
          "--skip-git-repo-check",
          "--dangerously-bypass-approvals-and-sandbox",
          "--color",
          "never",
        ];
      }
      case "agy": {
        const safeModel = resolveSafeAgyModel(member?.model, member?.effort);
        const effort = member?.effort ?? "medium";
        return [
          "--no-server",
          "--dangerously-skip-permissions",
          "--model",
          safeModel,
          "--effort",
          effort,
          "--new-project",
        ];
      }
      case "dsh": {
        return [
          "--profile",
          "headless",
          "--permission-mode",
          "workspace-write",
          "--approval-policy",
          "never",
        ];
      }
      case "pi": {
        const args = ["-p", "--no-session", "--no-skills"];
        if (member?.model) args.push("--model", member.model);
        if (member?.effort) {
          args.push("--thinking", member.effort === "none" ? "off" : member.effort);
        }
        return args;
      }
      default:
        return undefined;
    }
  }

  let scheduler: FrontierScheduler;

  const webhookEngine = new WebhookEngine({
    db,
    adapters,
    emitEvent,
    getInitialPrompt: (id): string | undefined => ptySupervisor.getInitialPrompt(id),
    getSessionContext: (id): string | undefined => ptySupervisor.getSessionContext(id),
    onCircuitBreak: (memberId, reason) => scheduler.tripCircuitBreaker(memberId, reason),
    onLastAssistantMessage: (memberId, text) => scheduler.recordLastAssistantMessage(memberId, text),
    ingestToken: options.ingestToken,
  });

  const ptySupervisor: PtySupervisor = new PtySupervisor({
    db,
    adapters,
    getDaemonUrl,
    adapterOptions: options.adapterOptions,
    ptySpawn: options.ptySpawn,
    getMemberToken: id => webhookEngine.getToken(id) ?? webhookEngine.issueToken(id),
    onPtyData: (runId, memberId, chunk) => emitEvent({ type: "member.pty_data", runId, memberId, chunk }),
    onMemberUpdated: member => emitEvent({ type: "member.updated", runId: member.runId, member }),
    onRunUpdated: run => emitEvent({ type: "run.updated", run, insights: webhookEngine.computeRunInsights(run.id) }),
    onMemberExited: (runId, memberId, exitCode) => {
      void scheduler.handlePulseExit(runId, memberId, exitCode);
    },
  });

  scheduler = new FrontierScheduler({
    db,
    ptySupervisor,
    worktreeManager,
    emitEvent,
    issueMemberToken: id => webhookEngine.getToken(id) ?? webhookEngine.issueToken(id),
    computeInsights: runId => webhookEngine.computeRunInsights(runId),
    resolveBinary,
    buildLaunchArgs: defaultLaunchArgs,
    getDaemonUrl,
    dbPath: options.dbPath,
    gitOptions: options.gitOptions,
    oracleTimeoutMs: options.oracleTimeoutMs,
    pulseTimeoutMs: options.pulseTimeoutMs,
    orQuorumGraceMs: options.orQuorumGraceMs,
    hedgeDelayMs: options.hedgeDelayMs,
    hasCustomBinaryResolver: options.binaryResolver !== undefined,
  });

  const wsHub: WsHub = new WsHub(app.server, ptySupervisor, db);

  app.register(cors, {
    origin: (origin, callback) => callback(null, allowedOrigin(origin)),
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  });

  if (options.staticDir) {
    app.register(fastifyStatic, { root: resolve(options.staticDir) });
    app.setNotFoundHandler((req, reply) => {
      const pathname = req.url.split("?")[0];
      if (
        (req.method === "GET" || req.method === "HEAD")
        && pathname !== "/api"
        && !pathname.startsWith("/api/")
        && pathname !== "/ws"
      ) {
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({ message: `Route ${req.method}:${req.url} not found` });
    });
  } else if (options.enableRootFallbackPage) {
    app.get("/", async (_req, reply) => reply.type("text/html; charset=utf-8").send(ROOT_FALLBACK_HTML));
  }

  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    let status = error.statusCode ?? 500;
    if (error instanceof ZodError) status = 400;
    if (error instanceof PtyConflictError || /FOREIGN KEY constraint failed/.test(error.message)) status = 409;
    reply.code(status).send({ message: status >= 500 ? "Internal server error" : error.message });
  });

  const runById = (id: string) => required(db.getRun(id), "run");
  const memberById = (id: string) => required(db.getMember(id), "member");

  // 1. GET /api/health
  app.get("/api/health", async () =>
    HealthResponseSchema.parse({ ok: true, version: "0.2.0", uptimeMs: Date.now() - startTime }));

  // 1b. Adaptive Router Discovery & Calibration Endpoints
  app.get("/api/router/profiles", async () => {
    const profiles = discoverLocalProfiles({
      resolveBinary,
      hasCustomBinaryResolver: options.binaryResolver !== undefined,
    });
    return RouterProfilesResponseSchema.parse({
      profiles,
      stats: db.listCapabilityStats(),
    });
  });

  app.post("/api/router/calibrate", async req => {
    const input = CalibrateRouterRequestSchema.parse(req.body ?? {});
    assertAllowedProfiles(input.profiles);
    const result = await calibrateRouterProfiles({
      db,
      resolveBinary,
      request: input,
      hasCustomBinaryResolver: options.binaryResolver !== undefined,
    });
    return CalibrateRouterResponseSchema.parse(result);
  });

  // 2. GET /api/runs
  app.get("/api/runs", async () =>
    RunListResponseSchema.parse({ runs: db.listRuns() }));

  // 3. POST /api/runs (Initialize AND-OR Frontier Run)
  app.post("/api/runs", async (req, reply) => {
    const input = CreateRunRequestSchema.parse(req.body);
    if (!input.requirement.trim()) {
      throw new RequestError("Requirement cannot be blank", 400);
    }
    assertAllowedProfiles(input.profiles);
    const created = await scheduler.createRun(input);
    return reply.code(201).send(CreateRunResponseSchema.parse(created));
  });

  // 4. GET /api/runs/:id
  app.get<ById & { Querystring: { eventLimit?: string } }>("/api/runs/:id", async req => {
    const run = runById(req.params.id);
    const rawLimit = req.query?.eventLimit ? Number(req.query.eventLimit) : 500;
    const eventLimit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 5000) : 500;
    return RunDetailResponseSchema.parse({
      run,
      nodes: db.listNodes(run.id),
      proposals: db.listProposals(run.id),
      ledger: db.listFalsifications(run.id),
      members: db.listMembers(run.id),
      events: db.listEvents(run.id, undefined, eventLimit),
      insights: webhookEngine.computeRunInsights(run.id),
    });
  });

  // 5. AND-OR Frontier Node Transition Routes
  app.post<ByRunAndNode>("/api/runs/:id/nodes/:nodeId/proposals", async req => {
    const input = SubmitProposalRequestSchema.parse(req.body);
    const res = await scheduler.submitProposal(req.params.id, req.params.nodeId, input);
    return SubmitProposalResponseSchema.parse(res);
  });

  app.post<ByRunAndNode>("/api/runs/:id/nodes/:nodeId/adjudicate", async req => {
    const input = AdjudicateNodeRequestSchema.parse(req.body);
    const res = await scheduler.adjudicateNode(req.params.id, req.params.nodeId, input);
    return AdjudicateNodeResponseSchema.parse(res);
  });

  app.post<ByRunAndNode>("/api/runs/:id/nodes/:nodeId/fission", async req => {
    const input = FissionNodeRequestSchema.parse(req.body);
    const res = await scheduler.fissionNode(req.params.id, req.params.nodeId, input);
    return FissionNodeResponseSchema.parse(res);
  });

  app.post<ByRunAndNode>("/api/runs/:id/nodes/:nodeId/escalate", async req => {
    const input = EscalateNodeRequestSchema.parse(req.body);
    const res = await scheduler.escalateNode(req.params.id, req.params.nodeId, input);
    return EscalateNodeResponseSchema.parse(res);
  });

  app.post<ByRunAndNode>("/api/runs/:id/nodes/:nodeId/deliver", async req => {
    const input = DeliverNodeRequestSchema.parse(req.body);
    const res = await scheduler.deliverNode(req.params.id, req.params.nodeId, input);
    return DeliverNodeResponseSchema.parse(res);
  });

  // 6. Falsification Ledger Routes
  app.get<ById>("/api/runs/:id/ledger", async req => {
    const run = runById(req.params.id);
    return { entries: db.listFalsifications(run.id) };
  });

  app.post<ById>("/api/runs/:id/ledger", async (req, reply) => {
    const run = runById(req.params.id);
    const input = CreateFalsificationRequestSchema.parse(req.body);
    const entry = db.createFalsification(run.id, {
      nodeId: input.nodeId ?? null,
      memberId: input.memberId ?? null,
      source: input.source ?? "AGENT_REPORT",
      hypothesis: input.hypothesis,
      evidence: input.evidence,
      constraintRule: input.constraintRule,
    });
    emitEvent({ type: "ledger.created", runId: run.id, entry });
    emitEvent({ type: "run.updated", run: db.getRun(run.id)!, insights: webhookEngine.computeRunInsights(run.id) });
    return reply.code(201).send(FalsificationEntrySchema.parse(entry));
  });

  // 7. Run-level Verified Diff & Workspace Merge Apply
  app.get<ById>("/api/runs/:id/diff", async req => {
    const run = runById(req.params.id);
    const root = run.rootNodeId ? db.getNode(run.rootNodeId) : null;
    const branch = run.integrationBranch ?? root?.branchName;
    if (!run.repoPath || !branch) {
      throw new RequestError("Run has no verified integration branch yet", 400);
    }
    const diffBase = root?.baseBranch ?? run.baseBranch;
    const diff = worktreeManager.getBranchDiff(run.repoPath, branch, diffBase, run.id);
    return RunDiffResponseSchema.parse({ diff });
  });

  app.post<ById>("/api/runs/:id/apply", async req => {
    const res = scheduler.applyVerifiedResult(req.params.id);
    return ApplyRunResultResponseSchema.parse(res);
  });

  // 8. POST /api/runs/:id/cancel
  app.post<ById>("/api/runs/:id/cancel", async req => {
    const run = runById(req.params.id);
    const nowIso = new Date().toISOString();
    scheduler.cancelTimersForRun(run.id);
    // Mark run CANCELLED first so pulse exit callbacks do not schedule downstream ticks or judges!
    db.updateRun(run.id, {
      status: "CANCELLED",
      completedAt: run.completedAt ?? nowIso,
    });
    for (const member of db.listMembers(run.id)) {
      if (ptySupervisor.isRunning(member.id)) {
        ptySupervisor.kill(member.id, true);
      } else if (ACTIVE_MEMBER_STATUSES.has(member.status)) {
        const updated = db.updateMember(member.id, {
          status: "TERMINATED",
          pid: null,
          currentTool: null,
          completedAt: member.completedAt ?? nowIso,
        });
        emitEvent({ type: "member.updated", runId: run.id, member: updated });
      }
    }
    const statsRun = db.recomputeRunStats(run.id);
    const cancelledRun: TeamRun = db.updateRun(statsRun.id, {
      status: "CANCELLED",
      completedAt: statsRun.completedAt ?? nowIso,
    });
    const insights = webhookEngine.computeRunInsights(cancelledRun.id);
    emitEvent({ type: "run.updated", run: cancelledRun, insights });
    return cancelledRun;
  });

  // 9. DELETE /api/runs/:id
  app.delete<ById>("/api/runs/:id", async (req, reply) => {
    const run = runById(req.params.id);
    scheduler.cancelTimersForRun(run.id);
    const cleanedPaths = new Set<string>();
    for (const member of db.listMembers(run.id)) {
      ptySupervisor.forget(member.id);
      webhookEngine.revokeToken(member.id);
      if (run.repoPath && member.worktreePath && member.worktreePath !== run.repoPath && !cleanedPaths.has(member.worktreePath)) {
        cleanedPaths.add(member.worktreePath);
        try {
          worktreeManager.removeWorktree(run.repoPath, member.worktreePath, member.branchName ?? undefined);
        } catch {
          // Best-effort worktree cleanup on run deletion.
        }
      }
    }
    for (const node of db.listNodes(run.id)) {
      if (run.repoPath && node.worktreePath && node.worktreePath !== run.repoPath && !cleanedPaths.has(node.worktreePath)) {
        cleanedPaths.add(node.worktreePath);
        try {
          worktreeManager.removeWorktree(run.repoPath, node.worktreePath, node.branchName ?? undefined);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    db.deleteRun(run.id);
    return reply.code(204).send();
  });

  // 10. Member PTY & Diff Routes
  app.get<ById>("/api/members/:id/output", async req => {
    const { id } = memberById(req.params.id);
    const output = ptySupervisor.getBuffer(id).getSnapshot();
    return MemberOutputResponseSchema.parse({
      memberId: id,
      output,
      byteLength: Buffer.byteLength(output, "utf8"),
    });
  });

  app.post<ById>("/api/members/:id/input", async (req, reply) => {
    const { id } = memberById(req.params.id);
    ptySupervisor.write(id, MemberInputRequestSchema.parse(req.body).data);
    return reply.code(204).send();
  });

  app.post<ById>("/api/members/:id/kill", async req => {
    const { id } = memberById(req.params.id);
    return ptySupervisor.kill(id);
  });

  app.get<ById>("/api/members/:id/diff", async req => {
    const member = memberById(req.params.id);
    if (!member.worktreePath) throw new RequestError("Member has no worktree");
    const run = runById(member.runId);
    return worktreeManager.getDiff(run.repoPath ?? member.worktreePath, member.worktreePath, run.baseBranch, member.id);
  });

  // 11. Webhook Ingestion & Lifecycle Hooks
  app.post("/api/webhooks/ingest", async req => {
    webhookEngine.verifyIngestAuth(req.headers.authorization, req.ip);
    return webhookEngine.ingest(req.body);
  });

  app.post<{ Params: { memberId: string } }>("/api/webhooks/lifecycle/:memberId", async req =>
    webhookEngine.handleLifecycleWebhook(req.params.memberId, req.headers.authorization, req.body));

  app.addHook("preClose", async () => wsHub.close());
  app.addHook("onClose", async () => {
    try {
      scheduler.dispose();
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

  async function stop() {
    await app.close();
  }

  return {
    app,
    db,
    adapters,
    worktreeManager,
    ptySupervisor,
    webhookEngine,
    scheduler,
    wsHub,
    start,
    stop,
  };
}

export type DaemonServer = ReturnType<typeof createDaemonServer>;
