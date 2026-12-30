import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  RunInsightsSchema,
  WebhookIngestRequestSchema,
  WebhookIngestResponseSchema,
  WebhookRequestSchema,
  type FrontierNode,
  type MemberStatus,
  type NormalizedHookEvent,
  type ProgressSource,
  type RunEventKind,
  type RunEventRecord,
  type RunInsightRecommendation,
  type RunInsights,
  type RunMember,
  type TokenUsage,
  type TokenUsageInput,
  type WebhookDecision,
  type WebhookIngestResponse,
  type WsEventEnvelope,
} from "@swarm-it/protocol";
import type { AdapterRegistry } from "../adapters/index.js";
import { truncateWork } from "../adapters/types.js";
import type { SwarmDatabase } from "../db/index.js";
import { isPathWithinContractScope, normalizeRelativePath } from "../worktree/index.js";
import { NotFoundError, RequestError, UnauthorizedError } from "./errors.js";

export { NotFoundError, RequestError, UnauthorizedError } from "./errors.js";

export function verifyBearerToken(expectedToken: string, authHeader?: string): boolean {
  const provided = /^Bearer ([^\s]+)$/i.exec(authHeader ?? "")?.[1];
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return !!expectedToken && !!provided && timingSafeEqual(digest(expectedToken), digest(provided));
}

export function isLoopbackAddress(remoteAddress?: string): boolean {
  if (!remoteAddress) return false;
  return remoteAddress === "127.0.0.1"
    || remoteAddress === "::1"
    || remoteAddress === "::ffff:127.0.0.1"
    || remoteAddress === "localhost";
}

export interface WebhookEngineOptions {
  db: SwarmDatabase;
  adapters: AdapterRegistry;
  emitEvent: (event: WsEventEnvelope) => void;
  getInitialPrompt?: (memberId: string) => string | undefined;
  getSessionContext?: (memberId: string) => string | undefined;
  onCircuitBreak?: (memberId: string, reason: string) => void;
  onLastAssistantMessage?: (memberId: string, text: string) => void;
  ingestToken?: string;
}

const TERMINAL_MEMBER_STATUSES = new Set<MemberStatus>([
  "COMPLETED",
  "FAILED",
  "CIRCUIT_BROKEN",
  "TERMINATED",
]);
const DEAD_MEMBER_STATUSES = new Set<MemberStatus>(["FAILED", "CIRCUIT_BROKEN", "TERMINATED"]);
const ACTIVE_MEMBER_STATUSES = new Set<MemberStatus>(["SPAWNING", "ACTIVE", "TOOL_ACTIVE", "WAITING"]);

const MUTATING_FILE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "create_file",
  "delete_file",
  "replace_in_file",
  "apply_patch",
  "str_replace_editor",
]);

function extractTargetPathsFromToolInput(toolInput?: Record<string, unknown>): string[] {
  if (!toolInput) return [];
  const candidates: string[] = [];
  for (const key of [
    "path",
    "Path",
    "file_path",
    "filePath",
    "TargetFile",
    "targetFile",
    "target_file",
    "AbsolutePath",
    "absolutePath",
  ]) {
    const val = toolInput[key];
    if (typeof val === "string" && val.trim()) candidates.push(val.trim());
  }
  return candidates;
}

function addTokens(base: TokenUsage, delta: TokenUsage): TokenUsage {
  return {
    inputTokens: base.inputTokens + delta.inputTokens,
    outputTokens: base.outputTokens + delta.outputTokens,
    cacheReadTokens: base.cacheReadTokens + delta.cacheReadTokens,
    cacheWriteTokens: base.cacheWriteTokens + delta.cacheWriteTokens,
    totalTokens: base.totalTokens + delta.totalTokens,
  };
}

function hasNonZeroTokens(usage: TokenUsage): boolean {
  return usage.inputTokens > 0
    || usage.outputTokens > 0
    || usage.cacheReadTokens > 0
    || usage.cacheWriteTokens > 0
    || usage.totalTokens > 0;
}

function mergeTokenInputs(
  primary?: TokenUsageInput,
  fallback?: TokenUsageInput,
): TokenUsageInput | undefined {
  if (!primary && !fallback) return undefined;
  return {
    inputTokens: primary?.inputTokens ?? fallback?.inputTokens,
    outputTokens: primary?.outputTokens ?? fallback?.outputTokens,
    cacheReadTokens: primary?.cacheReadTokens ?? fallback?.cacheReadTokens,
    cacheWriteTokens: primary?.cacheWriteTokens ?? fallback?.cacheWriteTokens,
    totalTokens: primary?.totalTokens ?? fallback?.totalTokens,
    mode: primary?.mode ?? fallback?.mode,
  };
}

function formatToolSummary(toolName?: string, toolInput?: Record<string, unknown>): string | undefined {
  if (!toolName) return undefined;
  const input = toolInput ?? {};
  const target = [
    input.path, input.Path, input.file_path, input.filePath, input.TargetFile,
    input.targetFile, input.target_file, input.AbsolutePath, input.absolutePath,
    input.command, input.cmd, input.CommandLine, input.commandLine, input.command_line,
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0);
  return target
    ? truncateWork(`Running ${toolName}: ${target}`)
    : truncateWork(`Running ${toolName}`);
}

function serializeTraceDetail(value: unknown, maxChars = 4000): string | null {
  if (value === undefined || value === null) return null;
  let text: string;
  if (typeof value === "string") {
    text = value.trim();
  } else if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length === 0) return null;
    try {
      text = JSON.stringify(value, null, 2);
    } catch {
      text = String(value);
    }
  } else {
    text = String(value);
  }
  if (!text) return null;
  return text.length <= maxChars ? text : text.slice(0, maxChars - 1) + "…";
}

interface OpenSpanState {
  startedAtIso: string;
  startedAtMs: number;
  toolName?: string;
  detail?: string | null;
}

export class WebhookEngine {
  private readonly tokens = new Map<string, string>();
  private readonly openTools = new Map<string, OpenSpanState>();
  private readonly openTurns = new Map<string, OpenSpanState>();
  private readonly fileEditCounts = new Map<string, Map<string, number>>();

  constructor(private readonly options: WebhookEngineOptions) {}

  issueToken(memberId: string): string {
    const token = randomBytes(32).toString("hex");
    this.setToken(memberId, token);
    return token;
  }

  getToken(memberId: string): string | undefined {
    return this.tokens.get(memberId);
  }

  setToken(memberId: string, token: string): void {
    this.tokens.set(memberId, token);
  }

  revokeToken(memberId: string): void {
    this.tokens.delete(memberId);
    this.openTools.delete(memberId);
    this.openTurns.delete(memberId);
    this.fileEditCounts.delete(memberId);
  }

  verifyIngestAuth(authHeader: string | undefined, remoteAddress: string | undefined): void {
    const expected = this.options.ingestToken ?? process.env.SWARM_INGEST_TOKEN;
    if (expected && expected.length > 0) {
      if (!verifyBearerToken(expected, authHeader)) {
        throw new UnauthorizedError("Invalid or missing ingest token");
      }
      return;
    }
    if (!isLoopbackAddress(remoteAddress)) {
      throw new UnauthorizedError("Ingest endpoint requires loopback origin or SWARM_INGEST_TOKEN");
    }
  }

  async handleLifecycleWebhook(
    memberId: string,
    authHeader: string | undefined,
    rawBody: unknown,
  ): Promise<WebhookDecision> {
    const existing = this.options.db.getMember(memberId);
    if (!existing) throw new NotFoundError("Unknown member: " + memberId);
    const token = this.getToken(memberId);
    if (!token || !verifyBearerToken(token, authHeader)) throw new UnauthorizedError();

    const request = WebhookRequestSchema.parse(rawBody);
    const targetRunId = request.runId ?? existing.runId;
    const result = this.ingestInternal({
      runId: targetRunId,
      memberId,
      cliType: request.cliType,
      rawPayload: request.rawPayload,
    });
    return result.decision;
  }

  async ingest(rawBody: unknown): Promise<WebhookIngestResponse> {
    const req = WebhookIngestRequestSchema.parse(rawBody);
    return this.ingestInternal(req);
  }

  computeRunInsights(runId: string): RunInsights {
    const { db } = this.options;
    const run = db.getRun(runId);
    if (!run) throw new NotFoundError("Unknown run: " + runId);
    const members = db.listMembers(runId);
    const nodes = db.listNodes(runId).filter(n => n.status !== "SUPERSEDED");
    const { oraclePassCount, oracleFailCount } = db.countOracleEvents(runId);
    const ledger = db.listFalsifications(runId);

    const orNodeCount = nodes.filter(n => n.kind === "OR").length;
    const andNodeCount = nodes.filter(n => n.kind === "AND").length;
    const leafNodeCount = nodes.filter(n => n.kind === "LEAF").length;

    let readyFrontierWidth = 0;
    for (const n of nodes) {
      if (n.status === "READY" || n.status === "RUNNING") {
        readyFrontierWidth += n.kind === "OR" && !n.winningProposalId ? Math.max(1, n.candidateCount) : 1;
      }
    }

    const completedNodes = Math.max(run.completedNodes, nodes.filter(n => n.status === "COMPLETED").length);
    const avgTokensPerCompletedNode = completedNodes > 0
      ? Math.round(run.tokenUsage.totalTokens / completedNodes)
      : 0;

    const cacheDenominator = run.tokenUsage.inputTokens + run.tokenUsage.cacheReadTokens;
    const cacheHitRatio = cacheDenominator > 0
      ? Math.min(1, run.tokenUsage.cacheReadTokens / cacheDenominator)
      : 0;

    const outputToInputRatio = run.tokenUsage.inputTokens > 0
      ? run.tokenUsage.outputTokens / run.tokenUsage.inputTokens
      : 0;

    const totalToolCalls = members.reduce((sum, m) => sum + m.toolCallCount, 0);
    const totalErrors = members.reduce((sum, m) => sum + m.errorCount, 0);
    const errorRate = totalToolCalls > 0 ? totalErrors / totalToolCalls : 0;

    const endTime = run.completedAt ? Date.parse(run.completedAt) : Date.now();
    const elapsedMs = Math.max(1, endTime - Date.parse(run.createdAt));
    const setupSharePct = run.setupDurationMs != null
      ? Math.min(100, Math.max(0, (run.setupDurationMs / elapsedMs) * 100))
      : 0;

    const recommendations: RunInsightRecommendation[] = [];
    if (run.circuitBreakCount > 0) {
      recommendations.push({
        id: "circuit-breaks-active",
        severity: "info",
        title: "Attention loops intercepted & reset",
        detail: `${run.circuitBreakCount} poisoned pulse(s) were terminated by the circuit breaker and respawned with clean context + falsification rules.`,
      });
    }
    if (run.autoEscalationCount > 0) {
      recommendations.push({
        id: "auto-escalated-or",
        severity: "info",
        title: "Stuck slices auto-escalated to OR tournaments",
        detail: `${run.autoEscalationCount} slice(s) shifted from single-path retry into multi-hypothesis OR parallel breakout.`,
      });
    }
    if (oracleFailCount > 0 && oraclePassCount === 0) {
      recommendations.push({
        id: "oracle-rejections",
        severity: "warn",
        title: "External Oracle rejecting unverified deliveries",
        detail: `${oracleFailCount} delivery attempt(s) failed deterministic verification. Inspect the Falsification Ledger for exact failure evidence.`,
      });
    }
    if (readyFrontierWidth > run.maxConcurrency) {
      recommendations.push({
        id: "concurrency-saturated",
        severity: "info",
        title: "Frontier width exceeds concurrency cap",
        detail: `${readyFrontierWidth} orthogonal tasks ready vs maxConcurrency=${run.maxConcurrency}. Increase concurrency to accelerate wall-clock completion.`,
      });
    }
    if (cacheDenominator >= 5000 && cacheHitRatio < 0.2) {
      recommendations.push({
        id: "low-cache-hit",
        severity: "info",
        title: "Low prompt cache reuse",
        detail: `Cache hit ratio is ${Math.round(cacheHitRatio * 100)}%. Keep node contracts stable across pulses to maximize prefix caching.`,
      });
    }

    return RunInsightsSchema.parse({
      runId: run.id,
      peakConcurrentMembers: run.peakConcurrentMembers,
      readyFrontierWidth,
      orNodeCount,
      andNodeCount,
      leafNodeCount,
      oraclePassCount,
      oracleFailCount,
      circuitBreakCount: run.circuitBreakCount,
      autoEscalationCount: run.autoEscalationCount,
      falsificationPrunedCount: ledger.length,
      hedgedPulseCount: run.hedgedPulseCount,
      avgTokensPerCompletedNode,
      cacheHitRatio,
      outputToInputRatio,
      errorRate,
      setupSharePct,
      recommendations,
    });
  }

  private evaluatePreToolGuardrails(
    member: RunMember,
    node: FrontierNode | null,
    workRoot: string | null,
    toolName?: string,
    toolInput?: Record<string, unknown>,
  ): { denyReason?: string; tripBreakReason?: string } {
    if (!node) return {};

    // 1. Hard attention budget check
    if (member.toolCallCount + 1 > node.contract.maxToolCalls) {
      return {
        tripBreakReason: `Exceeded pulse attention budget (${node.contract.maxToolCalls} tool calls) on "${node.title}".`,
      };
    }

    // 2. Hard read-only & file-scope contract check
    if (toolName && MUTATING_FILE_TOOLS.has(toolName)) {
      const readOnly = node.contract.readOnly || member.pulseKind === "ADJUDICATE";
      if (readOnly) {
        return {
          denyReason: `Pulse "${member.name}" (${member.pulseKind ?? member.role}) is READ-ONLY. Do not mutate files.`,
        };
      }

      const targets = extractTargetPathsFromToolInput(toolInput);
      for (const rawTarget of targets) {
        const rel = normalizeRelativePath(rawTarget, workRoot ?? undefined);
        if (!rel) continue;
        if (!isPathWithinContractScope(rel, node.contract.allowedPaths, node.contract.forbiddenPaths)) {
          return {
            denyReason: `File "${rel}" is outside your node contract scope (allowed: ${
              node.contract.allowedPaths.join(", ") || "workspace"
            }). Stay within your slice or call swarm-it escalate.`,
          };
        }

        // Track edit thrashing on the exact same file
        let perFile = this.fileEditCounts.get(member.id);
        if (!perFile) {
          perFile = new Map();
          this.fileEditCounts.set(member.id, perFile);
        }
        const edits = (perFile.get(rel) ?? 0) + 1;
        perFile.set(rel, edits);
        if (edits >= 6 && member.errorCount >= 2) {
          return {
            tripBreakReason: `Edit-thrashing loop detected: modified "${rel}" ${edits} times with ${member.errorCount} errors in one pulse.`,
          };
        }
      }
    }

    return {};
  }

  private ingestInternal(req: ReturnType<typeof WebhookIngestRequestSchema.parse>): WebhookIngestResponse {
    const { db, adapters, emitEvent } = this.options;
    const nowIso = new Date().toISOString();
    const startMs = Date.now();
    let pendingCircuitBreak: { memberId: string; reason: string } | null = null;

    const outcome = db.transaction(() => {
      if (req.memberId) {
        const checkMember = db.getMember(req.memberId);
        if (!checkMember) throw new NotFoundError("Unknown member: " + req.memberId);
        if (req.runId && checkMember.runId !== req.runId) {
          throw new RequestError("Member does not belong to requested run", 400);
        }
      }

      // 1. Resolve or auto-create TeamRun
      let runCreated = false;
      let run = req.runId ? db.getRun(req.runId) : null;
      if (!run && req.externalRunId) {
        run = db.getRunByExternalId(req.externalRunId);
      }

      if (!run) {
        const cliType = req.run?.cliType ?? req.cliType ?? req.member?.cliType ?? "generic";
        const requirement = req.run?.requirement ?? req.run?.title ?? "External CLI Team Run";
        const title = req.run?.title
          ?? (req.run?.requirement ? truncateWork(req.run.requirement, 80) ?? "CLI Team Run" : "CLI Team Run");
        run = db.createRun({
          id: req.runId,
          externalRunId: req.externalRunId ?? null,
          title,
          requirement,
          repoPath: req.run?.repoPath ?? null,
          baseBranch: req.run?.baseBranch ?? "main",
          cliType,
          mode: "DIRECT_LEAF",
          status: req.run?.status ?? "RUNNING",
          progressPct: req.run?.progressPct ?? 0,
          progressSource: req.run?.progressPct !== undefined ? "explicit" : "auto",
          summary: req.run?.summary ?? null,
        });
        runCreated = true;
      } else if (req.run || (req.externalRunId && !run.externalRunId)) {
        run = db.updateRun(run.id, {
          ...(req.externalRunId && !run.externalRunId ? { externalRunId: req.externalRunId } : {}),
          ...(req.run?.title !== undefined ? { title: req.run.title } : {}),
          ...(req.run?.requirement !== undefined ? { requirement: req.run.requirement } : {}),
          ...(req.run?.repoPath !== undefined ? { repoPath: req.run.repoPath } : {}),
          ...(req.run?.baseBranch !== undefined ? { baseBranch: req.run.baseBranch } : {}),
          ...(req.run?.cliType !== undefined ? { cliType: req.run.cliType } : {}),
          ...(req.run?.summary !== undefined ? { summary: req.run.summary } : {}),
        });
      }

      // 2. Normalize rawPayload if present
      const existingById = req.memberId ? db.getMember(req.memberId) : null;
      let normalizedHook: NormalizedHookEvent | null = null;
      if (req.rawPayload !== undefined) {
        const cliType = req.cliType ?? req.member?.cliType ?? existingById?.cliType ?? run.cliType;
        normalizedHook = adapters.get(cliType).normalizeEvent(req.rawPayload);
      }

      // 3. Resolve or auto-create RunMember (never create ghost members on pure run-level webhooks)
      const hasMemberContext = Boolean(
        req.memberId
        || req.externalMemberId
        || req.member
        || req.parentExternalMemberId
        || normalizedHook !== null,
      );

      let member: RunMember | null = existingById;
      const updatedMembers = new Map<string, RunMember>();

      if (hasMemberContext) {
        const nativeSessionId = req.member?.nativeSessionId ?? normalizedHook?.nativeSessionId ?? undefined;
        if (!member && req.externalMemberId) {
          member = db.getMemberByExternalId(run.id, req.externalMemberId);
        }
        if (!member && nativeSessionId) {
          member = db.getMemberByNativeSessionId(run.id, nativeSessionId);
        }
        if (!member && !req.externalMemberId && req.member?.name) {
          member = db.getMemberByName(run.id, req.member.name);
        }

        let resolvedParentId: string | null | undefined;
        let pendingParentExternalId: string | null | undefined;
        if (req.parentExternalMemberId) {
          const parent = db.getMemberByExternalId(run.id, req.parentExternalMemberId);
          if (parent && parent.id !== member?.id) {
            resolvedParentId = parent.id;
            pendingParentExternalId = null;
          } else {
            resolvedParentId = null;
            pendingParentExternalId = req.parentExternalMemberId;
          }
        }

        if (!member) {
          const defaultStatus: MemberStatus = req.member?.status
            ?? (req.event?.kind === "member_spawn" ? "SPAWNING" : "ACTIVE");
          const defaultRole = req.member?.role
            ?? (req.parentExternalMemberId ? "WORKER" : run.totalMemberCount === 0 ? "LEAD" : "WORKER");
          const name = req.member?.name
            ?? req.externalMemberId
            ?? (defaultRole === "LEAD" ? "Lead" : "Pulse");

          member = db.createMember(run.id, {
            nodeId: req.member?.nodeId ?? req.nodeId ?? null,
            pulseKind: req.member?.pulseKind ?? null,
            lens: req.member?.lens ?? null,
            externalMemberId: req.externalMemberId ?? null,
            parentMemberId: resolvedParentId ?? null,
            pendingParentExternalId: pendingParentExternalId ?? null,
            name,
            role: defaultRole,
            cliType: req.member?.cliType ?? req.cliType ?? run.cliType,
            model: req.member?.model ?? normalizedHook?.model ?? null,
            status: defaultStatus,
            currentWork: req.member?.currentWork ?? normalizedHook?.currentWork ?? "",
            currentTool: req.member?.currentTool ?? null,
            worktreePath: req.member?.worktreePath ?? null,
            branchName: req.member?.branchName ?? null,
            nativeSessionId: nativeSessionId ?? null,
            pid: req.member?.pid ?? null,
          });
          updatedMembers.set(member.id, member);
        } else {
          const correlationPatch: Parameters<SwarmDatabase["updateMember"]>[1] = {};
          if (req.externalMemberId && !member.externalMemberId) {
            correlationPatch.externalMemberId = req.externalMemberId;
          }
          if (nativeSessionId && !member.nativeSessionId) {
            correlationPatch.nativeSessionId = nativeSessionId;
          }
          if ((req.nodeId || req.member?.nodeId) && !member.nodeId) {
            correlationPatch.nodeId = req.member?.nodeId ?? req.nodeId ?? null;
          }
          if (resolvedParentId !== undefined && !member.parentMemberId) {
            correlationPatch.parentMemberId = resolvedParentId;
            correlationPatch.pendingParentExternalId = pendingParentExternalId ?? null;
          } else if (pendingParentExternalId !== undefined && !member.parentMemberId) {
            correlationPatch.pendingParentExternalId = pendingParentExternalId;
          }
          if (Object.keys(correlationPatch).length > 0) {
            member = db.updateMember(member.id, correlationPatch);
            updatedMembers.set(member.id, member);
          }
        }

        if (member.externalMemberId) {
          for (const child of db.listPendingChildren(run.id, member.externalMemberId)) {
            if (child.id !== member.id) {
              const patchedChild = db.updateMember(child.id, {
                parentMemberId: member.id,
                pendingParentExternalId: null,
              });
              updatedMembers.set(patchedChild.id, patchedChild);
            }
          }
        }
      }

      const webhookToken = member
        ? (this.getToken(member.id) ?? this.issueToken(member.id))
        : null;

      // 4. Determine effective event kind
      const isSessionStart = normalizedHook?.kind === "session_start";
      const hookRunEventKind: RunEventKind | undefined = normalizedHook
        ? (normalizedHook.kind === "session_start" ? "member_spawn" : normalizedHook.kind)
        : undefined;
      const effectiveKind: RunEventKind | undefined = req.event?.kind
        ?? hookRunEventKind
        ?? (req.rawPayload !== undefined && normalizedHook === null
          ? undefined
          : req.usage
            ? "token_usage"
            : req.progress
              ? "progress"
              : req.member
                ? "member_update"
                : req.run
                  ? "run_update"
                  : undefined);

      const mergedTokenInput = mergeTokenInputs(req.usage, normalizedHook?.tokenUsage);
      const mergedProgress = req.progress ?? normalizedHook?.progress;
      const toolName = req.event?.toolName
        ?? (normalizedHook && (normalizedHook.kind === "pre_tool_use" || normalizedHook.kind === "post_tool_use")
          ? normalizedHook.toolName
          : undefined);
      const toolInput = req.event?.toolInput
        ?? (normalizedHook && (normalizedHook.kind === "pre_tool_use" || normalizedHook.kind === "post_tool_use")
          ? normalizedHook.toolInput
          : undefined);
      const toolError = req.event?.error
        ?? (normalizedHook && (normalizedHook.kind === "post_tool_use" || normalizedHook.kind === "stop")
          ? normalizedHook.error
          : undefined);

      // 5. Evaluate pulse lifecycle, scope guardrails & loop circuit breakers
      let decision: WebhookDecision = { action: "allow" };
      let tokenDelta: TokenUsage | null = null;
      let setupDurationMs = run.setupDurationMs ?? null;
      let spanStartAt: string | null = null;
      let spanDurationMs: number | null = null;
      let spanDetail: string | null = null;
      let spanErrorText: string | null = toolError ?? null;

      const boundNode = member?.nodeId ? db.getNode(member.nodeId) : null;

      if (member) {
        const internal = db.getMemberInternal(member.id)!;
        let nextStatus: MemberStatus = req.member?.status ?? member.status;
        let nextCurrentWork = req.member?.currentWork
          ?? normalizedHook?.currentWork
          ?? member.currentWork;
        let nextCurrentTool: string | null = req.member?.currentTool !== undefined
          ? req.member.currentTool
          : member.currentTool ?? null;
        let nextTurnCount = member.turnCount;
        let nextToolCallCount = member.toolCallCount;
        let nextErrorCount = member.errorCount;
        let nextErrorStreak = member.repeatedErrorStreak;
        let nextCompletedAt: string | null = member.completedAt ?? null;
        let nextPid: number | null = req.member?.pid !== undefined ? req.member.pid : member.pid ?? null;

        if (isSessionStart) {
          if (!req.member?.status && !DEAD_MEMBER_STATUSES.has(member.status)) {
            nextStatus = "ACTIVE";
            nextCompletedAt = null;
          }
          this.openTurns.set(member.id, { startedAtIso: nowIso, startedAtMs: startMs });
          const sessionPrompt = this.options.getSessionContext?.(member.id)
            ?? this.options.getInitialPrompt?.(member.id);
          if (sessionPrompt?.trim()) {
            decision = { action: "allow", injectMessage: sessionPrompt };
          }
        } else if (effectiveKind === "turn_start") {
          if (!req.member?.status && !DEAD_MEMBER_STATUSES.has(member.status)) {
            nextStatus = "ACTIVE";
            nextCompletedAt = null;
          }
          if (member.turnCount === 0) {
            const firstTurnContext = this.options.getSessionContext?.(member.id);
            if (firstTurnContext?.trim()) {
              decision = { action: "allow", injectMessage: firstTurnContext };
            }
          }
          nextCurrentTool = req.member?.currentTool ?? null;
          nextTurnCount += 1;
          const turnPrompt = normalizedHook?.kind === "turn_start" ? normalizedHook.prompt : undefined;
          spanDetail = serializeTraceDetail(turnPrompt);
          spanStartAt = nowIso;
          this.openTurns.set(member.id, { startedAtIso: nowIso, startedAtMs: startMs, detail: spanDetail });
          if (!req.member?.currentWork && turnPrompt) {
            nextCurrentWork = truncateWork(turnPrompt) ?? nextCurrentWork;
          }
        } else if (effectiveKind === "pre_tool_use") {
          if (DEAD_MEMBER_STATUSES.has(member.status) && !req.member?.status) {
            decision = { action: "deny", reason: "Pulse is " + member.status };
          } else {
            const guard = this.evaluatePreToolGuardrails(
              member,
              boundNode,
              member.worktreePath ?? run.repoPath ?? null,
              toolName,
              toolInput,
            );

            if (guard.tripBreakReason) {
              decision = { action: "deny", reason: guard.tripBreakReason };
              spanErrorText = guard.tripBreakReason;
              pendingCircuitBreak = { memberId: member.id, reason: guard.tripBreakReason };
            } else if (guard.denyReason) {
              decision = { action: "deny", reason: guard.denyReason };
              spanErrorText = guard.denyReason;
              nextErrorCount += 1;
              nextErrorStreak += 1;
              if (boundNode && nextErrorStreak >= boundNode.contract.maxErrorStreak) {
                const reason = `Repeated contract violations (${nextErrorStreak} consecutive blocked actions): ${guard.denyReason}`;
                pendingCircuitBreak = { memberId: member.id, reason };
              }
            } else {
              const reviewOnly = normalizedHook?.kind === "pre_tool_use" && normalizedHook.reviewOnly;
              if (!req.member?.status) {
                nextStatus = reviewOnly ? "ACTIVE" : "TOOL_ACTIVE";
              }
              nextCurrentTool = req.member?.currentTool ?? toolName ?? nextCurrentTool;
              nextToolCallCount += 1;
              const inputDetail = serializeTraceDetail(toolInput);
              spanStartAt = nowIso;
              spanDetail = inputDetail;
              this.openTools.set(member.id, {
                startedAtIso: nowIso,
                startedAtMs: startMs,
                toolName,
                detail: inputDetail,
              });
              if (!req.member?.currentWork) {
                nextCurrentWork = normalizedHook?.currentWork
                  ?? formatToolSummary(toolName, toolInput)
                  ?? nextCurrentWork;
              }
            }
          }
        } else if (effectiveKind === "post_tool_use") {
          if (!req.member?.status && member.status === "TOOL_ACTIVE") {
            nextStatus = "ACTIVE";
          }
          nextCurrentTool = req.member?.currentTool ?? null;
          if (toolError) {
            nextErrorCount += 1;
            nextErrorStreak += 1;
            if (boundNode && nextErrorStreak >= boundNode.contract.maxErrorStreak) {
              pendingCircuitBreak = {
                memberId: member.id,
                reason: `Attention loop detected: ${nextErrorStreak} consecutive tool errors (${truncateWork(toolError, 140) ?? "tool error"}).`,
              };
            }
          } else {
            nextErrorStreak = 0;
          }
          const openTool = this.openTools.get(member.id);
          this.openTools.delete(member.id);
          spanStartAt = openTool?.startedAtIso ?? nowIso;
          if (openTool) {
            spanDurationMs = Math.max(1, Date.now() - openTool.startedAtMs);
          }
          const inputDetail = openTool?.detail ?? serializeTraceDetail(toolInput);
          const outputDetail = normalizedHook?.kind === "post_tool_use"
            ? serializeTraceDetail(normalizedHook.toolResponse, 3000)
            : null;
          const sections = [
            inputDetail ? `Input:\n${inputDetail}` : null,
            outputDetail ? `Output:\n${outputDetail}` : null,
            toolError ? `Error:\n${toolError}` : null,
          ].filter(Boolean);
          spanDetail = sections.length > 0 ? sections.join("\n\n") : null;
        } else if (effectiveKind === "stop") {
          const openTurn = this.openTurns.get(member.id);
          if (openTurn) {
            spanStartAt = openTurn.startedAtIso;
            spanDurationMs = Math.max(1, Date.now() - openTurn.startedAtMs);
          }
          const cont = normalizedHook?.kind === "stop" && normalizedHook.continuationActive;
          const lastMsg = normalizedHook?.kind === "stop" ? normalizedHook.lastAssistantMessage?.trim() : undefined;
          spanDetail = serializeTraceDetail(lastMsg);
          if (lastMsg) {
            this.options.onLastAssistantMessage?.(member.id, lastMsg);
          }
          if (!req.member?.status && !DEAD_MEMBER_STATUSES.has(member.status)) {
            nextStatus = cont ? "WAITING" : "COMPLETED";
          }
          nextCurrentTool = null;
          if (nextStatus === "COMPLETED") {
            this.openTurns.delete(member.id);
            this.openTools.delete(member.id);
            nextCompletedAt = nextCompletedAt ?? nowIso;
          }
        } else if (effectiveKind === "session_end") {
          if (!req.member?.status && !DEAD_MEMBER_STATUSES.has(member.status)) nextStatus = "COMPLETED";
          nextCurrentTool = null;
          nextCompletedAt = nextCompletedAt ?? nowIso;
        } else if (effectiveKind === "interrupt") {
          if (!req.member?.status) nextStatus = "TERMINATED";
          nextCurrentTool = null;
          nextCompletedAt = nextCompletedAt ?? nowIso;
        }

        if (req.member?.status) {
          if (TERMINAL_MEMBER_STATUSES.has(req.member.status)) {
            nextCompletedAt = nextCompletedAt ?? nowIso;
            nextCurrentTool = null;
            nextPid = null;
          } else {
            nextCompletedAt = null;
          }
        }

        if (!req.member?.currentWork && !normalizedHook?.currentWork && req.event?.summary && effectiveKind === "member_update") {
          nextCurrentWork = truncateWork(req.event.summary) ?? nextCurrentWork;
        }

        // Monotonic token aggregation
        let nextMemberUsage = member.tokenUsage;
        let nextCumulative = internal.lastCumulative;
        if (mergedTokenInput) {
          if (mergedTokenInput.mode === "cumulative") {
            const prev = internal.lastCumulative;
            const nextIn = mergedTokenInput.inputTokens !== undefined
              ? Math.max(prev.inputTokens, mergedTokenInput.inputTokens)
              : prev.inputTokens;
            const nextOut = mergedTokenInput.outputTokens !== undefined
              ? Math.max(prev.outputTokens, mergedTokenInput.outputTokens)
              : prev.outputTokens;
            const nextCR = mergedTokenInput.cacheReadTokens !== undefined
              ? Math.max(prev.cacheReadTokens, mergedTokenInput.cacheReadTokens)
              : prev.cacheReadTokens;
            const nextCW = mergedTokenInput.cacheWriteTokens !== undefined
              ? Math.max(prev.cacheWriteTokens, mergedTokenInput.cacheWriteTokens)
              : prev.cacheWriteTokens;
            const dIn = nextIn - prev.inputTokens;
            const dOut = nextOut - prev.outputTokens;
            const dCR = nextCR - prev.cacheReadTokens;
            const dCW = nextCW - prev.cacheWriteTokens;
            const nextTot = mergedTokenInput.totalTokens !== undefined
              ? Math.max(prev.totalTokens, mergedTokenInput.totalTokens)
              : prev.totalTokens + dIn + dOut + dCR + dCW;
            const dTot = nextTot - prev.totalTokens;

            tokenDelta = {
              inputTokens: dIn,
              outputTokens: dOut,
              cacheReadTokens: dCR,
              cacheWriteTokens: dCW,
              totalTokens: dTot,
            };
            nextCumulative = {
              inputTokens: nextIn,
              outputTokens: nextOut,
              cacheReadTokens: nextCR,
              cacheWriteTokens: nextCW,
              totalTokens: nextTot,
            };
          } else {
            const dIn = mergedTokenInput.inputTokens ?? 0;
            const dOut = mergedTokenInput.outputTokens ?? 0;
            const dCR = mergedTokenInput.cacheReadTokens ?? 0;
            const dCW = mergedTokenInput.cacheWriteTokens ?? 0;
            const dTot = mergedTokenInput.totalTokens ?? (dIn + dOut + dCR + dCW);
            tokenDelta = {
              inputTokens: dIn,
              outputTokens: dOut,
              cacheReadTokens: dCR,
              cacheWriteTokens: dCW,
              totalTokens: dTot,
            };
          }
          if (hasNonZeroTokens(tokenDelta)) {
            nextMemberUsage = addTokens(member.tokenUsage, tokenDelta);
          }
        }

        const nextMember = db.updateMember(member.id, {
          name: req.member?.name ?? member.name,
          role: req.member?.role ?? member.role,
          cliType: req.member?.cliType ?? member.cliType,
          model: req.member?.model !== undefined
            ? req.member.model
            : (normalizedHook?.model ?? member.model),
          status: nextStatus,
          currentWork: nextCurrentWork,
          currentTool: nextCurrentTool,
          worktreePath: req.member?.worktreePath !== undefined ? req.member.worktreePath : member.worktreePath,
          branchName: req.member?.branchName !== undefined ? req.member.branchName : member.branchName,
          nativeSessionId: req.member?.nativeSessionId !== undefined
            ? req.member.nativeSessionId
            : (normalizedHook?.nativeSessionId ?? member.nativeSessionId),
          pid: nextPid,
          tokenUsage: nextMemberUsage,
          lastCumulative: nextCumulative,
          turnCount: nextTurnCount,
          toolCallCount: nextToolCallCount,
          errorCount: nextErrorCount,
          repeatedErrorStreak: nextErrorStreak,
          completedAt: nextCompletedAt,
        });
        member = nextMember;
        updatedMembers.set(nextMember.id, nextMember);

        if (setupDurationMs == null && effectiveKind === "pre_tool_use") {
          setupDurationMs = Math.max(0, Date.now() - Date.parse(run.createdAt));
        }
      } else if (mergedTokenInput) {
        if (mergedTokenInput.mode === "cumulative") {
          const prev = run.tokenUsage;
          const nextIn = mergedTokenInput.inputTokens !== undefined
            ? Math.max(prev.inputTokens, mergedTokenInput.inputTokens)
            : prev.inputTokens;
          const nextOut = mergedTokenInput.outputTokens !== undefined
            ? Math.max(prev.outputTokens, mergedTokenInput.outputTokens)
            : prev.outputTokens;
          const nextCR = mergedTokenInput.cacheReadTokens !== undefined
            ? Math.max(prev.cacheReadTokens, mergedTokenInput.cacheReadTokens)
            : prev.cacheReadTokens;
          const nextCW = mergedTokenInput.cacheWriteTokens !== undefined
            ? Math.max(prev.cacheWriteTokens, mergedTokenInput.cacheWriteTokens)
            : prev.cacheWriteTokens;
          const dIn = nextIn - prev.inputTokens;
          const dOut = nextOut - prev.outputTokens;
          const dCR = nextCR - prev.cacheReadTokens;
          const dCW = nextCW - prev.cacheWriteTokens;
          const nextTot = mergedTokenInput.totalTokens !== undefined
            ? Math.max(prev.totalTokens, mergedTokenInput.totalTokens)
            : prev.totalTokens + dIn + dOut + dCR + dCW;
          tokenDelta = {
            inputTokens: dIn,
            outputTokens: dOut,
            cacheReadTokens: dCR,
            cacheWriteTokens: dCW,
            totalTokens: nextTot - prev.totalTokens,
          };
        } else {
          const dIn = mergedTokenInput.inputTokens ?? 0;
          const dOut = mergedTokenInput.outputTokens ?? 0;
          const dCR = mergedTokenInput.cacheReadTokens ?? 0;
          const dCW = mergedTokenInput.cacheWriteTokens ?? 0;
          const dTot = mergedTokenInput.totalTokens ?? (dIn + dOut + dCR + dCW);
          tokenDelta = {
            inputTokens: dIn,
            outputTokens: dOut,
            cacheReadTokens: dCR,
            cacheWriteTokens: dCW,
            totalTokens: dTot,
          };
        }
      }

      // 6. Recompute stats & handle run_complete / run_fail
      const isRunComplete = effectiveKind === "run_complete" || req.run?.status === "COMPLETED";
      const isRunFail = effectiveKind === "run_fail" || req.run?.status === "FAILED";

      if (isRunComplete || isRunFail) {
        const targetMemberStatus: MemberStatus = isRunComplete ? "COMPLETED" : "FAILED";
        for (const existing of db.listMembers(run.id)) {
          if (ACTIVE_MEMBER_STATUSES.has(existing.status)) {
            const closed = db.updateMember(existing.id, {
              status: targetMemberStatus,
              pid: null,
              currentTool: null,
              completedAt: existing.completedAt ?? nowIso,
            });
            updatedMembers.set(closed.id, closed);
            if (member && closed.id === member.id) member = closed;
          }
        }
      }

      const statsRun = db.recomputeRunStats(run.id);
      const nextTokenUsage = tokenDelta && hasNonZeroTokens(tokenDelta)
        ? addTokens(statsRun.tokenUsage, tokenDelta)
        : statsRun.tokenUsage;

      let progressSource: ProgressSource = statsRun.progressSource ?? "auto";
      let progressPct = statsRun.progressPct;

      if (req.run?.progressPct !== undefined || mergedProgress?.progressPct !== undefined) {
        const rawPct = req.run?.progressPct ?? mergedProgress!.progressPct!;
        progressPct = Math.min(100, Math.max(0, rawPct));
        progressSource = "explicit";
      } else if (mergedProgress?.total !== undefined && mergedProgress.total > 0) {
        progressPct = Math.min(100, Math.round(((mergedProgress.completed ?? 0) * 100) / mergedProgress.total));
        progressSource = "explicit";
      } else if (progressSource === "auto" && statsRun.totalNodes === 0 && statsRun.totalMemberCount > 0) {
        const allMembers = db.listMembers(run.id);
        const completedCount = allMembers.filter(m => m.status === "COMPLETED").length;
        const pct = Math.min(95, Math.round((completedCount * 100) / statsRun.totalMemberCount));
        progressPct = Math.max(progressPct, pct);
      }

      let nextRunStatus = req.run?.status ?? statsRun.status;
      let nextCompletedAt = statsRun.completedAt ?? null;
      let parallelDurationMs = statsRun.parallelDurationMs ?? null;

      if (isRunComplete) {
        nextRunStatus = "COMPLETED";
        progressPct = 100;
        nextCompletedAt = nextCompletedAt ?? nowIso;
        if (setupDurationMs != null && parallelDurationMs == null) {
          parallelDurationMs = Math.max(0, Date.now() - Date.parse(statsRun.createdAt) - setupDurationMs);
        }
      } else if (isRunFail) {
        nextRunStatus = "FAILED";
        nextCompletedAt = nextCompletedAt ?? nowIso;
        if (setupDurationMs != null && parallelDurationMs == null) {
          parallelDurationMs = Math.max(0, Date.now() - Date.parse(statsRun.createdAt) - setupDurationMs);
        }
      } else if (statsRun.status === "QUEUED" && (hasMemberContext || effectiveKind !== undefined)) {
        nextRunStatus = "RUNNING";
      }

      const finalRun = db.updateRun(run.id, {
        status: nextRunStatus,
        progressPct,
        progressSource,
        tokenUsage: nextTokenUsage,
        setupDurationMs,
        parallelDurationMs,
        completedAt: nextCompletedAt,
      });

      let eventRecord: RunEventRecord | undefined;
      if (effectiveKind !== undefined) {
        const summary = req.event?.summary
          ?? (member?.currentWork ? `${effectiveKind}: ${member.currentWork}` : effectiveKind);
        eventRecord = db.recordEvent({
          runId: finalRun.id,
          nodeId: member?.nodeId ?? req.nodeId ?? null,
          memberId: member?.id ?? null,
          kind: effectiveKind,
          summary,
          currentWork: member?.currentWork ?? null,
          toolName: toolName ?? null,
          decisionAction: decision.action,
          tokenDelta: tokenDelta && hasNonZeroTokens(tokenDelta) ? tokenDelta : null,
          durationMs: req.event?.durationMs ?? spanDurationMs ?? (Date.now() - startMs),
          ...(spanStartAt ? { spanStartAt } : {}),
          ...(spanDetail ? { detail: spanDetail } : {}),
          ...(spanErrorText ? { errorText: spanErrorText } : {}),
        });
      }

      return {
        runCreated,
        finalRun,
        member,
        updatedMembers: [...updatedMembers.values()],
        eventRecord,
        webhookToken,
        decision,
      };
    });

    const insights = this.computeRunInsights(outcome.finalRun.id);
    if (outcome.runCreated) {
      emitEvent({ type: "run.created", run: outcome.finalRun });
    } else {
      emitEvent({ type: "run.updated", run: outcome.finalRun, insights });
    }
    for (const updatedMember of outcome.updatedMembers) {
      emitEvent({ type: "member.updated", runId: outcome.finalRun.id, member: updatedMember });
    }
    if (outcome.eventRecord) {
      emitEvent({ type: "run.event", runId: outcome.finalRun.id, event: eventRecordOrThrow(outcome.eventRecord) });
    }

    if (pendingCircuitBreak) {
      const { memberId, reason } = pendingCircuitBreak;
      this.options.onCircuitBreak?.(memberId, reason);
    }

    return WebhookIngestResponseSchema.parse({
      ok: true,
      run: this.options.db.getRun(outcome.finalRun.id) ?? outcome.finalRun,
      member: outcome.member ? (this.options.db.getMember(outcome.member.id) ?? outcome.member) : null,
      webhookToken: outcome.webhookToken,
      decision: outcome.decision,
    });
  }
}

function eventRecordOrThrow(event: RunEventRecord): RunEventRecord {
  return event;
}
