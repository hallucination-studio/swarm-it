import { existsSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_EXPLORATION_LENSES,
  type AdjudicateNodeRequest,
  type AdjudicateNodeResponse,
  type AgentProfile,
  type ApplyRunResultResponse,
  type CapabilityDomain,
  type CliType,
  type CreateRunRequest,
  type CreateRunResponse,
  type DeliverNodeRequest,
  type DeliverNodeResponse,
  type EscalateNodeRequest,
  type EscalateNodeResponse,
  type FalsificationEntry,
  type FissionNodeRequest,
  type FissionNodeResponse,
  type FrontierNode,
  type MemberRole,
  type MemberStatus,
  type NodeProposal,
  type ProposedSlice,
  type PulseKind,
  type RunMember,
  type RunMode,
  type SubmitProposalRequest,
  type SubmitProposalResponse,
  type TeamRun,
  type WsEventEnvelope,
} from "@swarm-it/protocol";
import { truncateWork } from "../adapters/types.js";
import type { CliLaunchConfig } from "../adapters/index.js";
import type { SwarmDatabase } from "../db/index.js";
import type { PtySupervisor } from "../pty/index.js";
import {
  assertAllowedCliModel,
  assertAllowedProfiles,
  classifyDomain,
  discoverLocalProfiles,
  evaluateGateZero,
  makeProfileId,
  recommendedEffortForPulse,
  resolveSafeAgyModel,
  selectBestProfile,
} from "../router/index.js";
import { NotFoundError, RequestError } from "../webhook/errors.js";
import { git, type GitOptions, type WorktreeManager } from "../worktree/index.js";
import { buildPulseCapsule } from "./capsules.js";
import { runDeterministicOracle } from "./oracle.js";
import { planParallelRepairSlices } from "./repair-planner.js";

const ACTIVE_MEMBER_STATUSES = new Set<MemberStatus>([
  "SPAWNING",
  "ACTIVE",
  "TOOL_ACTIVE",
  "WAITING",
]);

function sanitizeSlug(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9_.-]+/g, "-")
    .replace(/^[^a-zA-Z0-9_]+/, "")
    .replace(/-+/g, "-")
    .slice(0, 28);
  return cleaned || fallback;
}

function roleForPulse(kind: PulseKind): MemberRole {
  switch (kind) {
    case "EXPLORE":
      return "EXPLORER";
    case "ADJUDICATE":
      return "JUDGE";
    case "FISSION":
      return "ARCHITECT";
    case "INTEGRATE":
      return "INTEGRATOR";
    case "IMPLEMENT":
      return "BUILDER";
  }
}

export interface FrontierSchedulerOptions {
  db: SwarmDatabase;
  ptySupervisor: PtySupervisor;
  worktreeManager: WorktreeManager;
  emitEvent: (event: WsEventEnvelope) => void;
  issueMemberToken: (memberId: string) => string;
  computeInsights: (runId: string) => ReturnType<import("../webhook/engine.js").WebhookEngine["computeRunInsights"]>;
  resolveBinary: (cliType: CliType) => string | null;
  buildLaunchArgs: (cliType: CliType, memberId: string, systemContext?: string) => string[] | undefined;
  getDaemonUrl: () => string;
  dbPath?: string;
  gitOptions?: GitOptions;
  oracleTimeoutMs?: number;
  pulseTimeoutMs?: number;
  orQuorumGraceMs?: number;
  hedgeDelayMs?: number;
  hasCustomBinaryResolver?: boolean;
}

function extractOracleThroughput(output?: string | null): number {
  if (!output) return 0;
  const match = /throughput\s*[=:]\s*([0-9][0-9,_.]*)/i.exec(output);
  if (!match?.[1]) return 0;
  const num = Number(match[1].replace(/[,_]/g, ""));
  return Number.isFinite(num) ? num : 0;
}

export class FrontierScheduler {
  private readonly tickRunning = new Set<string>();
  private readonly tickQueued = new Set<string>();
  private readonly escalationHypotheses = new Map<string, string[]>();
  private readonly integrationConflicts = new Map<string, string>();
  private readonly lastMessages = new Map<string, string>();
  private readonly pulseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly memberRunMap = new Map<string, string>();
  private readonly quorumTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly nodeRunMap = new Map<string, string>();
  private readonly hedgeWatchers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly degradedClisByRun = new Map<string, Set<CliType>>();
  private readonly degradedProfilesByRun = new Map<string, Set<string>>();
  private readonly inFlightNodeOps = new Map<string, number>();
  private readonly submittingMembers = new Set<string>();
  private readonly parallelRepairUsedNodes = new Set<string>();
  private readonly reapTimers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(private readonly options: FrontierSchedulerOptions) {}

  private effectivePulseTimeoutMs(pulseKind: PulseKind): number {
    const base = this.options.pulseTimeoutMs ?? (this.options.hasCustomBinaryResolver ? 0 : 240_000);
    if (base <= 0) return 0;
    return pulseKind === "ADJUDICATE" ? Math.min(base, 85_000) : base;
  }

  private effectiveOrQuorumGraceMs(): number {
    const grace = this.options.orQuorumGraceMs ?? (this.options.hasCustomBinaryResolver ? 0 : 12_000);
    return grace > 0 ? grace : 0;
  }

  private markCliDegraded(runId: string, cliType: CliType, profileId?: string | null): void {
    const hasCompletedOnCli = this.options.db
      .listMembers(runId)
      .some(m => m.cliType === cliType && m.status === "COMPLETED");
    if (!hasCompletedOnCli) {
      let set = this.degradedClisByRun.get(runId);
      if (!set) {
        set = new Set<CliType>();
        this.degradedClisByRun.set(runId, set);
      }
      set.add(cliType);
    }
    if (profileId) {
      let pset = this.degradedProfilesByRun.get(runId);
      if (!pset) {
        pset = new Set<string>();
        this.degradedProfilesByRun.set(runId, pset);
      }
      pset.add(profileId);
    }
  }

  private recordOnlineBanditOutcome(
    run: TeamRun,
    node: FrontierNode | null,
    member: RunMember | null,
    passed: boolean,
    timedOut = false,
    errorText?: string | null,
  ): void {
    if (!member) return;
    const durationMs = Math.max(250, Date.now() - Date.parse(member.startedAt));
    const domain: CapabilityDomain = classifyDomain({
      title: node?.title,
      prompt: node?.prompt,
      allowedPaths: node?.contract.allowedPaths,
      explicitDomain: node?.contract.domain,
      pulseKind: member.pulseKind,
    });
    const matchedProfile =
      run.profiles.find(p => p.id === member.profileId) ?? {
        id: member.profileId ?? makeProfileId(member.cliType, member.model, member.effort),
        cliType: member.cliType,
        model: member.model ?? null,
        effort: member.effort ?? "medium",
        enabled: true,
        costWeight: 1,
      };
    this.options.db.recordPulseCapabilityOutcome({
      profile: matchedProfile,
      domain,
      passed,
      durationMs,
      timedOut,
      errorText: errorText ?? null,
    });
  }

  private ensureHedgeWatcher(run: TeamRun): void {
    if (!run.enableHedging || this.hedgeWatchers.has(run.id)) return;
    const checkEveryMs = this.options.hedgeDelayMs != null
      ? Math.max(120, Math.min(2000, Math.floor(this.options.hedgeDelayMs / 2)))
      : (this.options.hasCustomBinaryResolver ? 0 : 4000);
    if (checkEveryMs <= 0) return;
    const interval = setInterval(() => {
      const latest = this.options.db.getRun(run.id);
      if (!latest || ["COMPLETED", "FAILED", "CANCELLED"].includes(latest.status)) {
        this.clearHedgeWatcher(run.id);
        return;
      }
      this.scheduleTick(run.id);
    }, checkEveryMs);
    interval.unref?.();
    this.hedgeWatchers.set(run.id, interval);
  }

  private clearHedgeWatcher(runId: string): void {
    const interval = this.hedgeWatchers.get(runId);
    if (interval) {
      clearInterval(interval);
      this.hedgeWatchers.delete(runId);
    }
  }

  private clearPulseTimer(memberId: string): void {
    const timer = this.pulseTimers.get(memberId);
    if (timer) {
      clearTimeout(timer);
      this.pulseTimers.delete(memberId);
    }
    this.memberRunMap.delete(memberId);
  }

  private clearQuorumTimer(nodeId: string): void {
    const timer = this.quorumTimers.get(nodeId);
    if (timer) {
      clearTimeout(timer);
      this.quorumTimers.delete(nodeId);
    }
    this.nodeRunMap.delete(nodeId);
  }

  cancelTimersForRun(runId: string): void {
    this.clearHedgeWatcher(runId);
    for (const [memberId, rId] of [...this.memberRunMap.entries()]) {
      if (rId === runId) this.clearPulseTimer(memberId);
    }
    for (const [nodeId, rId] of [...this.nodeRunMap.entries()]) {
      if (rId === runId) this.clearQuorumTimer(nodeId);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.reapTimers) clearTimeout(timer);
    this.reapTimers.clear();
    for (const runId of [...this.hedgeWatchers.keys()]) this.clearHedgeWatcher(runId);
    for (const memberId of [...this.pulseTimers.keys()]) this.clearPulseTimer(memberId);
    for (const nodeId of [...this.quorumTimers.keys()]) this.clearQuorumTimer(nodeId);
  }

  private armPulseWatchdog(run: TeamRun, member: RunMember, pulseKind: PulseKind): void {
    this.clearPulseTimer(member.id);
    const timeoutMs = this.effectivePulseTimeoutMs(pulseKind);
    if (timeoutMs <= 0) return;
    this.memberRunMap.set(member.id, run.id);
    const timer = setTimeout(() => {
      this.clearPulseTimer(member.id);
      const latestRun = this.options.db.getRun(run.id);
      const latestMember = this.options.db.getMember(member.id);
      if (
        !latestRun ||
        ["COMPLETED", "FAILED", "CANCELLED"].includes(latestRun.status) ||
        !latestMember ||
        !ACTIVE_MEMBER_STATUSES.has(latestMember.status)
      ) {
        return;
      }
      this.markCliDegraded(run.id, latestMember.cliType, latestMember.profileId);
      const latestNode = latestMember.nodeId ? this.options.db.getNode(latestMember.nodeId) : null;
      this.recordOnlineBanditOutcome(latestRun, latestNode, latestMember, false, true, "Wall-clock pulse timeout");
      const reason = `Pulse ${latestMember.name} (${latestMember.cliType}) exceeded wall-clock timeout (${Math.round(timeoutMs / 1000)}s)`;
      const evt = this.options.db.recordEvent({
        runId: run.id,
        nodeId: latestMember.nodeId ?? null,
        memberId: latestMember.id,
        kind: "circuit_broken",
        summary: reason,
        currentWork: latestMember.currentWork,
        toolName: latestMember.currentTool ?? null,
        decisionAction: "deny",
        tokenDelta: null,
        durationMs: timeoutMs,
        errorText: reason,
      });
      this.options.emitEvent({ type: "run.event", runId: run.id, event: evt });
      if (this.options.ptySupervisor.isRunning(latestMember.id)) {
        this.options.ptySupervisor.kill(latestMember.id, true);
      } else {
        const terminated = this.options.db.updateMember(latestMember.id, {
          status: "TERMINATED",
          pid: null,
          currentTool: null,
          completedAt: new Date().toISOString(),
        });
        this.options.emitEvent({ type: "member.updated", runId: run.id, member: terminated });
        void this.handlePulseExit(run.id, latestMember.id, 124);
      }
    }, timeoutMs);
    timer.unref?.();
    this.pulseTimers.set(member.id, timer);
  }

  private maybeArmOrQuorumGrace(run: TeamRun, node: FrontierNode): void {
    const graceMs = this.effectiveOrQuorumGraceMs();
    if (graceMs <= 0 || node.candidateCount < 2 || this.quorumTimers.has(node.id)) return;
    const proposals = this.options.db.listProposals(run.id, node.id);
    const quorumNeeded = Math.min(node.candidateCount, Math.max(2, Math.ceil((node.candidateCount * 2) / 3)));
    const passingCount = proposals.filter(p => p.oracleResult?.passed).length;
    if (passingCount < quorumNeeded && proposals.length < quorumNeeded) return;

    const activeExplorers = this.options.db
      .listMembers(run.id, node.id)
      .filter(m => m.pulseKind === "EXPLORE" && ACTIVE_MEMBER_STATUSES.has(m.status));
    if (activeExplorers.length === 0) return;

    this.nodeRunMap.set(node.id, run.id);
    const timer = setTimeout(() => {
      this.clearQuorumTimer(node.id);
      const latestRun = this.options.db.getRun(run.id);
      const latestNode = this.options.db.getNode(node.id);
      if (
        !latestRun ||
        ["COMPLETED", "FAILED", "CANCELLED"].includes(latestRun.status) ||
        !latestNode ||
        latestNode.status !== "RUNNING"
      ) {
        return;
      }
      const stragglers = this.options.db
        .listMembers(run.id, node.id)
        .filter(m => m.pulseKind === "EXPLORE" && ACTIVE_MEMBER_STATUSES.has(m.status));
      const submittedMembers = new Set(
        this.options.db.listProposals(run.id, node.id).map(p => p.memberId).filter(Boolean),
      );
      for (const s of stragglers) {
        if (!submittedMembers.has(s.id) && !this.pulseWorktreeHasEdits(latestRun, latestNode, s)) {
          this.markCliDegraded(run.id, s.cliType, s.profileId);
        }
        this.clearPulseTimer(s.id);
        if (this.options.ptySupervisor.isRunning(s.id)) {
          this.options.ptySupervisor.kill(s.id, true);
        } else {
          const terminated = this.options.db.updateMember(s.id, {
            status: "TERMINATED",
            pid: null,
            currentTool: null,
            completedAt: new Date().toISOString(),
          });
          this.options.emitEvent({ type: "member.updated", runId: run.id, member: terminated });
        }
      }
      this.scheduleTick(run.id);
    }, graceMs);
    timer.unref?.();
    this.quorumTimers.set(node.id, timer);
  }

  recordLastAssistantMessage(memberId: string, text?: string): void {
    if (text?.trim()) {
      this.lastMessages.set(memberId, text.trim());
    }
  }

  private listInstalledClis(): CliType[] {
    return (["codex", "agy", "dsh", "pi"] as const).filter(c => Boolean(this.options.resolveBinary(c)));
  }

  private isolatedRunWorkspace(runId: string, baseBranch = "main"): string {
    const baseDir = !this.options.dbPath || this.options.dbPath === ":memory:"
      ? join(tmpdir(), "swarm-it-runs", runId)
      : join(homedir(), ".swarm-it", "runs", runId);
    mkdirSync(baseDir, { recursive: true });
    this.options.worktreeManager.ensureRepoBaseline(baseDir, baseBranch);
    return baseDir;
  }

  private resolveEffectiveBaseBranch(repoPath?: string | null, explicitBranch?: string): string {
    if (explicitBranch?.trim()) return explicitBranch.trim();
    if (!repoPath) return "main";
    try {
      const current = git(repoPath, ["symbolic-ref", "--short", "HEAD"], this.options.gitOptions).trim();
      if (current) return current;
    } catch {
      // Detached HEAD or non-git folder.
    }
    if (existsSync(repoPath) && this.options.worktreeManager.isGitRepository(repoPath)) {
      try {
        git(repoPath, ["checkout", "-B", "swarm-base", "HEAD"], this.options.gitOptions);
        return "swarm-base";
      } catch {
        // Empty repo without HEAD commit yet; ensureRepoBaseline will initialize "main".
      }
    }
    return "main";
  }

  private ensureRunRepoPath(run: TeamRun): string {
    if (run.repoPath && existsSync(run.repoPath)) {
      if (!this.options.worktreeManager.isGitRepository(run.repoPath)) {
        this.options.worktreeManager.ensureRepoBaseline(run.repoPath, run.baseBranch);
      }
      return run.repoPath;
    }
    const workspace = this.isolatedRunWorkspace(run.id, run.baseBranch);
    this.options.db.updateRun(run.id, { repoPath: workspace });
    return workspace;
  }

  private createIsolatedWorktree(
    run: TeamRun,
    fromRef: string,
    label: string,
  ): { worktreePath: string; branchName: string | null } {
    const repoPath = this.ensureRunRepoPath(run);
    const suffix = `${Date.now().toString(36).slice(-4)}-${Math.random().toString(36).slice(2, 6)}`;
    const runSlug = sanitizeSlug(run.id.slice(0, 8), "run");
    const slug = sanitizeSlug(`${label}-${suffix}`, "pulse");
    try {
      this.options.worktreeManager.ensureRepoBaseline(repoPath, run.baseBranch);
      return this.options.worktreeManager.createWorktree(repoPath, fromRef, runSlug, slug);
    } catch {
      return { worktreePath: repoPath, branchName: null };
    }
  }

  private emitNode(node: FrontierNode): void {
    this.options.emitEvent({ type: "node.updated", runId: node.runId, node });
  }

  private emitRun(runId: string): TeamRun {
    const updated = this.options.db.recomputeRunStats(runId);
    this.options.emitEvent({
      type: "run.updated",
      run: updated,
      insights: this.options.computeInsights(runId),
    });
    return updated;
  }

  private emitLedger(entry: FalsificationEntry): void {
    this.options.emitEvent({ type: "ledger.created", runId: entry.runId, entry });
  }

  private pickCliForSlot(
    run: TeamRun,
    index: number,
    preferDifferentFrom?: CliType,
    avoidDegraded = false,
  ): CliType {
    const candidates = run.workerClis.length > 0 ? run.workerClis : [run.cliType];
    const runnable = candidates.filter(c => c === "generic" || Boolean(this.options.resolveBinary(c)));
    let pool = runnable.length > 0 ? runnable : [run.cliType];
    if (avoidDegraded) {
      const degraded = this.degradedClisByRun.get(run.id);
      if (degraded && degraded.size > 0) {
        const healthy = pool.filter(c => !degraded.has(c));
        if (healthy.length > 0) pool = healthy;
      }
    }
    if (preferDifferentFrom && pool.length > 1) {
      const others = pool.filter(c => c !== preferDifferentFrom);
      if (others.length > 0) return others[index % others.length]!;
    }
    return pool[index % pool.length]!;
  }

  private resolveEffectiveProfiles(run: TeamRun): AgentProfile[] {
    if (run.profiles && run.profiles.length > 0) {
      return run.profiles.filter(p => p.enabled !== false);
    }
    const candidates = run.workerClis.length > 0 ? run.workerClis : [run.cliType];
    const discovered = discoverLocalProfiles({
      resolveBinary: this.options.resolveBinary,
      allowedClis: candidates,
      hasCustomBinaryResolver: Boolean(this.options.hasCustomBinaryResolver),
    });
    if (discovered.length > 0) return discovered;
    return candidates.map(c => ({
      id: makeProfileId(c, c === "agy" ? resolveSafeAgyModel(null, "medium") : null, "medium"),
      cliType: c,
      model: c === "agy" ? resolveSafeAgyModel(null, "medium") : null,
      effort: "medium",
      enabled: true,
      costWeight: 1,
    }));
  }

  private selectProfileForPulse(
    run: TeamRun,
    node: FrontierNode,
    pulseKind: PulseKind,
    opts?: {
      candidateIndex?: number;
      excludeProfileIds?: ReadonlySet<string>;
      preferDifferentCliFrom?: CliType;
    },
  ): AgentProfile | null {
    const { db, resolveBinary } = this.options;
    const pool = this.resolveEffectiveProfiles(run).filter(
      p => p.cliType === "generic" || Boolean(resolveBinary(p.cliType)),
    );
    if (pool.length === 0) return null;

    const domain = classifyDomain({
      title: node.title,
      prompt: node.prompt,
      allowedPaths: node.contract.allowedPaths,
      explicitDomain: node.contract.domain,
      pulseKind,
    });
    const targetEffort =
      pulseKind === "EXPLORE" && (opts?.candidateIndex ?? 0) < 2
        ? "medium"
        : recommendedEffortForPulse(
            pulseKind,
            node.attemptCount,
            node.contract.preferredEffort,
          );

    const activeMembers = db.listMembers(run.id).filter(m => ACTIVE_MEMBER_STATUSES.has(m.status));
    const activeCountByProfile = new Map<string, number>();
    const activeCountByCli = new Map<CliType, number>();
    for (const m of activeMembers) {
      if (m.profileId) {
        activeCountByProfile.set(m.profileId, (activeCountByProfile.get(m.profileId) ?? 0) + 1);
      }
      activeCountByCli.set(m.cliType, (activeCountByCli.get(m.cliType) ?? 0) + 1);
    }

    const excludeSet = new Set<string>(opts?.excludeProfileIds ?? []);
    if (pulseKind === "EXPLORE") {
      const existingExplorers = db
        .listMembers(run.id, node.id)
        .filter(m => m.pulseKind === "EXPLORE");
      const usedClis = new Set<CliType>();
      for (const m of existingExplorers) {
        if (m.profileId) excludeSet.add(m.profileId);
        usedClis.add(m.cliType);
      }
      // Enforce cross-CLI family diversity across OR contenders whenever distinct healthy CLIs remain
      const distinctUnusedCliExists = pool.some(
        p => !excludeSet.has(p.id) && !usedClis.has(p.cliType),
      );
      if (distinctUnusedCliExists) {
        for (const p of pool) {
          if (usedClis.has(p.cliType)) {
            excludeSet.add(p.id);
          }
        }
      }
    }

    const stats = db.listCapabilityStats();
    const choice = selectBestProfile({
      profiles: pool,
      stats,
      domain,
      pulseKind,
      targetEffort,
      attemptCount: node.attemptCount,
      activeCountByProfile,
      activeCountByCli,
      degradedProfileIds: this.degradedProfilesByRun.get(run.id),
      degradedClis: pulseKind === "EXPLORE" ? undefined : this.degradedClisByRun.get(run.id),
      excludeProfileIds: excludeSet.size > 0 ? excludeSet : undefined,
      preferDifferentCliFrom:
        opts?.preferDifferentCliFrom ?? (pulseKind === "ADJUDICATE" ? run.cliType : undefined),
      deterministic: Boolean(this.options.hasCustomBinaryResolver),
    });

    if (!choice) return null;
    assertAllowedCliModel(choice.profile.cliType, choice.profile.model);
    return choice.profile;
  }

  async createRun(input: CreateRunRequest): Promise<CreateRunResponse> {
    const { db, emitEvent, resolveBinary, getDaemonUrl } = this.options;
    assertAllowedProfiles(input.profiles);

    const cliType = input.cliType ?? "codex";
    const title = input.title ?? (truncateWork(input.requirement, 64) ?? "Frontier Run");
    const effectiveBaseBranch = this.resolveEffectiveBaseBranch(input.repoPath, input.baseBranch);
    const installed = this.listInstalledClis();
    const explicitProfileClis = input.profiles && input.profiles.length > 0
      ? [...new Set(input.profiles.filter(p => p.enabled !== false).map(p => p.cliType))]
      : [];
    const workerClis = input.workerClis && input.workerClis.length > 0
      ? input.workerClis
      : explicitProfileClis.length > 0
        ? explicitProfileClis
        : installed.length > 0 && installed.includes(cliType)
          ? installed
          : [cliType];

    const profiles = input.profiles && input.profiles.length > 0
      ? input.profiles
      : discoverLocalProfiles({
          resolveBinary,
          allowedClis: workerClis,
          hasCustomBinaryResolver: Boolean(this.options.hasCustomBinaryResolver),
        });
    assertAllowedProfiles(profiles);

    const gateZeroDecision = evaluateGateZero({
      requirement: input.requirement,
      repoPath: input.repoPath ?? null,
      verifyCommand: input.verifyCommand ?? null,
    });

    const applyGateZero =
      input.enableGateZero === true ||
      (input.mode === undefined && input.enableGateZero !== false && !this.options.hasCustomBinaryResolver);

    const mode: RunMode = applyGateZero
      ? (gateZeroDecision.action === "SINGLE_DIRECT"
          ? "DIRECT_LEAF"
          : gateZeroDecision.action === "TEAM_AND"
            ? "FISSION_AND"
            : "EXPLORE_OR")
      : (input.mode ?? "EXPLORE_OR");

    const candidateCount = input.candidateCount ?? 3;
    const maxConcurrency = input.maxConcurrency ?? 4;
    const enableHedging = input.enableHedging ?? true;
    const shouldLaunch = input.autoLaunch !== false;
    const hasBinary = shouldLaunch && (
      Boolean(resolveBinary(cliType)) ||
      workerClis.some(c => Boolean(resolveBinary(c)))
    );

    const repoPath = input.repoPath ?? (hasBinary ? this.isolatedRunWorkspace(crypto.randomUUID(), effectiveBaseBranch) : null);
    if (repoPath && hasBinary && !input.repoPath) {
      this.options.worktreeManager.ensureRepoBaseline(repoPath, effectiveBaseBranch);
    }

    let run = db.createRun({
      title,
      requirement: input.requirement,
      repoPath,
      baseBranch: effectiveBaseBranch,
      cliType,
      workerClis,
      profiles,
      gateZeroDecision,
      enableHedging,
      mode,
      maxConcurrency,
      candidateCount,
      verifyCommand: input.verifyCommand ?? null,
      requireHumanApproval: input.requireHumanApproval ?? false,
      status: hasBinary ? "RUNNING" : "QUEUED",
    });

    const rootKind = mode === "EXPLORE_OR" ? "OR" : mode === "FISSION_AND" ? "AND" : "LEAF";
    const rootPulseKind: PulseKind =
      rootKind === "OR" ? "EXPLORE" : rootKind === "AND" ? "FISSION" : "IMPLEMENT";
    const rootDomain = classifyDomain({
      title,
      prompt: input.requirement,
      pulseKind: rootPulseKind,
    });
    const rootBaseRef =
      repoPath && input.repoPath
        ? this.options.worktreeManager.snapshotWorkspaceIfDirty(repoPath, effectiveBaseBranch, run.id)
        : effectiveBaseBranch;
    const rootNode = db.createNode(run.id, {
      parentNodeId: null,
      kind: rootKind,
      status: "READY",
      title,
      prompt: input.requirement,
      depth: 0,
      orderIndex: 0,
      candidateCount,
      maxAttempts: rootKind === "AND" ? 3 : 2,
      requireHumanApproval: input.requireHumanApproval ?? false,
      baseBranch: rootBaseRef,
      contract: {
        verifyCommand: input.verifyCommand ?? null,
        domain: rootDomain,
        maxToolCalls: input.maxToolCallsPerPulse ?? 60,
        maxErrorStreak: 4,
      },
    });

    run = db.updateRun(run.id, { rootNodeId: rootNode.id });
    run = db.recomputeRunStats(run.id);

    emitEvent({ type: "run.created", run });
    this.emitNode(rootNode);

    if (hasBinary) {
      this.ensureHedgeWatcher(run);
      await this.tick(run.id);
      const latestRun = db.getRun(run.id)!;
      const latestRoot = db.getNode(rootNode.id)!;
      const members = db.listMembers(run.id);
      return {
        run: latestRun,
        rootNode: latestRoot,
        leadMember: members[0] ?? null,
      };
    }

    const launchCommand = `swarm-it run --daemon ${getDaemonUrl()} --run-id ${run.id} --cli ${cliType} -- ${cliType}`;
    return {
      run,
      rootNode,
      leadMember: null,
      launchCommand,
    };
  }

  scheduleTick(runId: string): void {
    void this.tick(runId).catch(() => {
      // Errors on individual nodes are recorded into events/ledger inside tick.
    });
  }

  async tick(runId: string): Promise<void> {
    if (this.disposed) return;
    if (this.tickRunning.has(runId)) {
      this.tickQueued.add(runId);
      return;
    }
    this.tickRunning.add(runId);
    try {
      do {
        this.tickQueued.delete(runId);
        await this.runSingleTick(runId);
      } while (this.tickQueued.has(runId));
    } finally {
      this.tickRunning.delete(runId);
    }
  }

  private async runSingleTick(runId: string): Promise<void> {
    const { db } = this.options;
    let run = db.getRun(runId);
    if (!run || ["COMPLETED", "FAILED", "CANCELLED"].includes(run.status)) return;
    if (run.status === "QUEUED") return;

    // 1. Unblock PENDING nodes whose dependencies are all COMPLETED, or fail if dependency FAILED
    let nodes = db.listNodes(runId);
    const nodeMap = new Map(nodes.map(n => [n.id, n]));
    for (const node of nodes) {
      if (node.status !== "PENDING") continue;
      const deps = node.dependsOnNodeIds.map(id => nodeMap.get(id)).filter((n): n is FrontierNode => Boolean(n));
      if (deps.some(d => d.status === "FAILED")) {
        const failed = db.updateNode(node.id, {
          status: "FAILED",
          summary: "Blocked by failed upstream dependency.",
          completedAt: new Date().toISOString(),
        });
        this.emitNode(failed);
      } else if (deps.every(d => d.status === "COMPLETED")) {
        // Ensure completed dependency branches are merged into parent integration branch before unblocking!
        if (node.parentNodeId) {
          const parent = db.getNode(node.parentNodeId);
          if (parent) {
            this.mergeCompletedChildrenIntoParent(run, parent, deps);
          }
        }
        const ready = db.updateNode(node.id, { status: "READY" });
        this.emitNode(ready);
      }
    }

    // 2. Progress composite parents (AND nodes & adjudicated OR nodes that spawned slice children)
    nodes = db.listNodes(runId);
    const byParent = new Map<string, FrontierNode[]>();
    for (const n of nodes) {
      if (!n.parentNodeId || n.status === "SUPERSEDED") continue;
      const list = byParent.get(n.parentNodeId) ?? [];
      list.push(n);
      byParent.set(n.parentNodeId, list);
    }

    for (const node of [...nodes].sort((a, b) => b.depth - a.depth)) {
      const children = byParent.get(node.id) ?? [];
      if (children.length === 0) continue;
      if (node.status === "COMPLETED" || node.status === "FAILED" || node.status === "SUPERSEDED") continue;

      if (children.some(c => c.status === "FAILED")) {
        this.killActivePulsesOnSubtree(run.id, node.id);
        const failed = db.updateNode(node.id, {
          status: "FAILED",
          summary: "One or more parallel child slices failed verification.",
          completedAt: new Date().toISOString(),
        });
        this.emitNode(failed);
        continue;
      }

      if (children.every(c => c.status === "COMPLETED")) {
        const activeIntegrators = db.listMembers(run.id, node.id).filter(
          m => m.pulseKind === "INTEGRATE" && ACTIVE_MEMBER_STATUSES.has(m.status),
        );
        if (activeIntegrators.length === 0 && node.status !== "INTEGRATING") {
          await this.integrateCompletedChildren(run, node, children);
        }
      }
    }

    // 3. Check OR nodes waiting for exploration convergence -> Adjudication
    nodes = db.listNodes(runId);
    for (const node of nodes) {
      if (node.kind !== "OR" || node.status !== "RUNNING") continue;
      const children = byParent.get(node.id) ?? [];
      if (children.length > 0) continue; // Already adjudicated and running AND slices
      if (node.spawnedCandidates < node.candidateCount) continue;

      const nodePulses = db.listMembers(run.id, node.id);
      const activeExplorers = nodePulses.filter(
        m => m.pulseKind === "EXPLORE" && ACTIVE_MEMBER_STATUSES.has(m.status),
      );
      if (activeExplorers.length > 0) continue;
      if ((this.inFlightNodeOps.get(node.id) ?? 0) > 0) continue;

      // All K exploration pulses finished!
      const proposals = db.listProposals(run.id, node.id);
      if (proposals.length === 0) {
        const failed = db.updateNode(node.id, {
          status: "FAILED",
          summary: "All OR exploration contenders exited without producing a valid proposal or passing solution.",
          completedAt: new Date().toISOString(),
        });
        this.emitNode(failed);
        continue;
      }

      if (node.requireHumanApproval) {
        const awaiting = db.updateNode(node.id, { status: "AWAITING_ADJUDICATION" });
        this.emitNode(awaiting);
        db.updateRun(run.id, { status: "AWAITING_HUMAN" });
        continue;
      }

      // Auto-adjudicate: 0s deterministic Oracle fast-track when objective Evidence decides!
      const awaiting = db.updateNode(node.id, { status: "AWAITING_ADJUDICATION" });
      this.emitNode(awaiting);

      const passingProposals = proposals.filter(p => p.oracleResult?.passed);
      const hasArchitecturalSlices = proposals.some(p => p.proposedSlices.length > 0);
      const judgeBinary = this.options.resolveBinary(this.pickCliForSlot(run, 0, run.cliType, true));

      if (!judgeBinary || proposals.length === 1) {
        await this.adjudicateNode(run.id, node.id, {
          winningProposalId: proposals[0]!.id,
          rationale: proposals.length === 1
            ? "Single surviving candidate proposal selected."
            : "Selected top-ranked proposal automatically.",
          critiques: [],
        });
      } else if (passingProposals.length === 1 && !hasArchitecturalSlices) {
        await this.adjudicateNode(run.id, node.id, {
          winningProposalId: passingProposals[0]!.id,
          rationale: `0s Oracle Fast-Track: sole contender passing deterministic external Oracle${passingProposals[0]!.verifyCommand ? ` \`${passingProposals[0]!.verifyCommand}\`` : ""}.`,
          critiques: [],
        });
      } else if (
        passingProposals.length >= 2 &&
        !hasArchitecturalSlices &&
        !this.options.hasCustomBinaryResolver &&
        (node.autoEscalated || passingProposals.some(p => extractOracleThroughput(p.oracleResult?.output) > 0))
      ) {
        const bestPassing = [...passingProposals].sort((a, b) => {
          const perfDiff = extractOracleThroughput(b.oracleResult?.output) - extractOracleThroughput(a.oracleResult?.output);
          if (perfDiff !== 0) return perfDiff;
          const durDiff = (a.oracleResult?.durationMs ?? 0) - (b.oracleResult?.durationMs ?? 0);
          if (durDiff !== 0) return durDiff;
          return (b.couplingScore ?? 0) - (a.couplingScore ?? 0);
        })[0]!;
        await this.adjudicateNode(run.id, node.id, {
          winningProposalId: bestPassing.id,
          rationale: `0s Oracle Fast-Track: selected highest-performing verified contender (${bestPassing.cliType}) passing deterministic Oracle.`,
          critiques: [],
        });
      } else {
        this.spawnPulseForNode(run, awaiting, "ADJUDICATE");
      }
    }

    // 4. Shared Work-Stealing Queue: pull READY nodes dynamically into open concurrency slots!
    run = db.recomputeRunStats(runId);
    if (run.status === "AWAITING_HUMAN") {
      this.emitRun(runId);
      return;
    }

    let availableSlots = Math.max(0, run.maxConcurrency - run.activeMemberCount);
    nodes = db.listNodes(runId);

    // Prioritize critical-path nodes that unblock downstream dependents first
    const dependentCount = new Map<string, number>();
    for (const n of nodes) {
      for (const depId of n.dependsOnNodeIds) {
        dependentCount.set(depId, (dependentCount.get(depId) ?? 0) + 1);
      }
    }
    const workQueue = [...nodes].sort((a, b) => {
      const depDiff = (dependentCount.get(b.id) ?? 0) - (dependentCount.get(a.id) ?? 0);
      if (depDiff !== 0) return depDiff;
      if (a.depth !== b.depth) return a.depth - b.depth;
      return a.orderIndex - b.orderIndex;
    });

    for (const node of workQueue) {
      if (availableSlots <= 0) break;

      if (node.kind === "OR" && (node.status === "READY" || (node.status === "RUNNING" && node.spawnedCandidates < node.candidateCount))) {
        const children = byParent.get(node.id) ?? [];
        if (children.length > 0) continue;
        let currentOr = node.status === "READY"
          ? db.updateNode(node.id, { status: "RUNNING" })
          : node;
        if (node.status === "READY") this.emitNode(currentOr);

        const hints = this.escalationHypotheses.get(node.id) ?? [];
        while (availableSlots > 0 && currentOr.spawnedCandidates < currentOr.candidateCount) {
          const idx = currentOr.spawnedCandidates;
          const lens = DEFAULT_EXPLORATION_LENSES[idx % DEFAULT_EXPLORATION_LENSES.length]!;
          const hint = hints[idx] ?? null;
          const spawned = this.spawnPulseForNode(run, currentOr, "EXPLORE", {
            candidateIndex: idx,
            lens,
            hypothesisHint: hint,
          });
          if (!spawned) break;
          currentOr = db.updateNode(currentOr.id, {
            spawnedCandidates: currentOr.spawnedCandidates + 1,
          });
          this.emitNode(currentOr);
          availableSlots--;
        }
        continue;
      }

      if (node.kind === "AND" && node.status === "READY") {
        const children = byParent.get(node.id) ?? [];
        if (children.length === 0) {
          const runningAnd = db.updateNode(node.id, { status: "RUNNING" });
          this.emitNode(runningAnd);
          if (this.spawnPulseForNode(run, runningAnd, "FISSION")) {
            availableSlots--;
          }
        }
        continue;
      }

      if (node.kind === "LEAF" && node.status === "READY") {
        const runningLeaf = db.updateNode(node.id, { status: "RUNNING" });
        this.emitNode(runningLeaf);
        if (this.spawnPulseForNode(run, runningLeaf, "IMPLEMENT")) {
          availableSlots--;
        }
      }
    }

    // 4b. Stall-Aware Speculative Hedging: when Ready Queue is drained and idle slots exist,
    //     only spawn a shadow pulse when the primary builder is genuinely stalled (no recent progress)
    //     or repeatedly failing — never duplicate healthy, actively advancing pulses!
    if (availableSlots > 0 && run.enableHedging) {
      const effectivePool = this.resolveEffectiveProfiles(run);
      if (effectivePool.length >= 2) {
        const stats = db.listCapabilityStats();
        for (const node of workQueue) {
          if (availableSlots <= 0) break;
          if (node.kind !== "LEAF" || node.status !== "RUNNING") continue;
          const nodeMembers = db.listMembers(run.id, node.id);
          const alreadyHedged = nodeMembers.some(m => Boolean(m.hedgedFromMemberId));
          if (alreadyHedged) continue;

          const activeImplementers = nodeMembers.filter(
            m => m.pulseKind === "IMPLEMENT" && ACTIVE_MEMBER_STATUSES.has(m.status),
          );
          if (activeImplementers.length !== 1) continue;
          const primary = activeImplementers[0]!;
          const nowMs = Date.now();
          const elapsedMs = nowMs - Date.parse(primary.startedAt);
          const lastProgressMs = Math.max(
            Date.parse(primary.updatedAt),
            Date.parse(primary.startedAt),
          );
          const idleMs = Math.max(0, nowMs - lastProgressMs);

          const domain = classifyDomain({
            title: node.title,
            prompt: node.prompt,
            allowedPaths: node.contract.allowedPaths,
            explicitDomain: node.contract.domain,
            pulseKind: "IMPLEMENT",
          });
          const domainMedians = stats
            .filter(s => s.domain === domain || s.domain === "general")
            .map(s => s.medianDurationMs);
          const fastestMedian = domainMedians.length > 0
            ? Math.min(...domainMedians)
            : 25_000;
          const hedgeThresholdMs =
            this.options.hedgeDelayMs ??
            (this.options.hasCustomBinaryResolver ? 0 : Math.max(18_000, Math.round(fastestMedian * 1.3)));
          const stallThresholdMs = this.options.hasCustomBinaryResolver
            ? hedgeThresholdMs
            : Math.max(60_000, Math.min(hedgeThresholdMs, 90_000));
          const isStalled = idleMs >= stallThresholdMs;
          const isStruggling = primary.repeatedErrorStreak >= 2 || primary.errorCount >= 3;

          if (hedgeThresholdMs > 0 && elapsedMs >= hedgeThresholdMs && (isStalled || isStruggling)) {
            const shadow = this.spawnPulseForNode(run, node, "IMPLEMENT", {
              hedgedFromMember: primary,
            });
            if (shadow) {
              availableSlots--;
              const hedgeReason = isStruggling
                ? `${primary.repeatedErrorStreak} repeated / ${primary.errorCount} total errors`
                : `idle ${Math.round(idleMs / 1000)}s`;
              const hedgeEvt = db.recordEvent({
                runId: run.id,
                nodeId: node.id,
                memberId: shadow.id,
                kind: "hedged_spawn",
                summary: `Speculative hedge spawned on ${shadow.cliType}${shadow.model ? ` (${shadow.model})` : ""} for ${primary.name} (${Math.round(elapsedMs / 1000)}s elapsed, ${hedgeReason})`,
                currentWork: shadow.currentWork,
                toolName: null,
                decisionAction: "allow",
                tokenDelta: null,
                durationMs: elapsedMs,
              });
              this.options.emitEvent({ type: "run.event", runId: run.id, event: hedgeEvt });
            }
          }
        }
      }
    }

    // 5. Check root completion / failure
    nodes = db.listNodes(runId);
    const root = run.rootNodeId ? nodes.find(n => n.id === run.rootNodeId) : nodes[0];
    const latestStats = db.recomputeRunStats(runId);

    if (root?.status === "COMPLETED" && latestStats.status !== "COMPLETED") {
      this.cancelTimersForRun(runId);
      const nowIso = new Date().toISOString();
      for (const m of db.listMembers(runId)) {
        if (this.options.ptySupervisor.isRunning(m.id)) {
          if (m.status === "COMPLETED") {
            // Reap lingering PTY quietly after winning delivery without flipping COMPLETED -> TERMINATED
            const mid = m.id;
            const reap = setTimeout(() => {
              this.reapTimers.delete(reap);
              if (this.disposed) return;
              if (this.options.ptySupervisor.isRunning(mid)) {
                this.options.ptySupervisor.kill(mid, true);
              }
            }, 400);
            reap.unref?.();
            this.reapTimers.add(reap);
          } else {
            this.options.ptySupervisor.kill(m.id, true);
          }
        }
      }
      const parallelDurationMs = latestStats.setupDurationMs != null
        ? Math.max(0, Date.now() - Date.parse(latestStats.createdAt) - latestStats.setupDurationMs)
        : null;
      db.updateRun(runId, {
        status: "COMPLETED",
        progressPct: 100,
        integrationBranch: root.branchName ?? latestStats.integrationBranch,
        summary: root.summary ?? latestStats.summary ?? "Completed AND-OR frontier execution.",
        parallelDurationMs,
        completedAt: nowIso,
      });
      const completeEvt = db.recordEvent({
        runId,
        nodeId: root.id,
        memberId: null,
        kind: "run_complete",
        summary: root.summary ?? "Frontier execution completed and verified.",
        currentWork: null,
        toolName: null,
        decisionAction: "allow",
        tokenDelta: null,
        durationMs: null,
      });
      this.options.emitEvent({ type: "run.event", runId, event: completeEvt });
    } else if (root?.status === "FAILED" && latestStats.activeMemberCount === 0 && latestStats.status !== "FAILED") {
      this.cancelTimersForRun(runId);
      const nowIso = new Date().toISOString();
      db.updateRun(runId, {
        status: "FAILED",
        integrationBranch: root.branchName ?? latestStats.integrationBranch,
        summary: root.summary ?? "Root frontier node failed verification.",
        completedAt: nowIso,
      });
      const failEvt = db.recordEvent({
        runId,
        nodeId: root.id,
        memberId: null,
        kind: "run_fail",
        summary: root.summary ?? "Root frontier node failed.",
        currentWork: null,
        toolName: null,
        decisionAction: "deny",
        tokenDelta: null,
        durationMs: null,
      });
      this.options.emitEvent({ type: "run.event", runId, event: failEvt });
    }

    this.emitRun(runId);
  }

  private resolveParentBaseBranch(run: TeamRun, node: FrontierNode): string {
    if (node.branchName && pulseReusesNodeBranch(node)) {
      return node.branchName;
    }
    if (node.parentNodeId) {
      const parent = this.options.db.getNode(node.parentNodeId);
      if (parent?.branchName) return parent.branchName;
      if (parent?.baseBranch) return parent.baseBranch;
    }
    return node.baseBranch ?? run.baseBranch;
  }

  private ensureParentIntegrationWorktree(run: TeamRun, parentNode: FrontierNode): FrontierNode {
    if (parentNode.worktreePath && parentNode.branchName && existsSync(parentNode.worktreePath)) {
      return parentNode;
    }
    const baseRef = parentNode.baseBranch ?? this.resolveParentBaseBranch(run, parentNode);
    const created = this.createIsolatedWorktree(run, baseRef, `int-${parentNode.id.slice(0, 6)}`);
    const updated = this.options.db.updateNode(parentNode.id, {
      baseBranch: baseRef,
      worktreePath: created.worktreePath,
      branchName: created.branchName,
    });
    this.emitNode(updated);
    return updated;
  }

  private mergeCompletedChildrenIntoParent(
    run: TeamRun,
    parentNode: FrontierNode,
    completedChildren: FrontierNode[],
  ): { ok: boolean; parent: FrontierNode; conflictMessage?: string } {
    const { db, worktreeManager } = this.options;
    const parent = this.ensureParentIntegrationWorktree(run, parentNode);
    if (!parent.worktreePath || !parent.branchName) {
      return { ok: true, parent };
    }

    for (const child of completedChildren) {
      if (child.mergedIntoParent) continue;
      if (!child.branchName || child.branchName === parent.branchName) {
        db.updateNode(child.id, { mergedIntoParent: true });
        continue;
      }
      const mergeRes = worktreeManager.mergeBranch(
        parent.worktreePath,
        child.branchName,
        `swarm-it: integrate slice "${child.title}"`,
      );
      if (!mergeRes.ok) {
        const conflictDetail = `Merge conflict integrating branch ${child.branchName} (${child.title}) into ${parent.branchName}: ${
          mergeRes.conflictFiles.join(", ") || mergeRes.output
        }`;
        return { ok: false, parent, conflictMessage: conflictDetail };
      }
      const marked = db.updateNode(child.id, { mergedIntoParent: true });
      this.emitNode(marked);
      if (mergeRes.commitSha) {
        db.updateNode(parent.id, { commitSha: mergeRes.commitSha });
      }
    }
    return { ok: true, parent: db.getNode(parent.id)! };
  }

  private async integrateCompletedChildren(
    run: TeamRun,
    node: FrontierNode,
    children: FrontierNode[],
  ): Promise<void> {
    const { db, worktreeManager } = this.options;
    let integrating = db.updateNode(node.id, { status: "INTEGRATING" });
    this.emitNode(integrating);

    const mergeOutcome = this.mergeCompletedChildrenIntoParent(run, integrating, children);
    integrating = mergeOutcome.parent;

    if (!mergeOutcome.ok) {
      const entry = db.createFalsification(run.id, {
        nodeId: node.id,
        source: "MERGE_CONFLICT",
        hypothesis: `Automatic merge of ${children.length} slices on "${node.title}"`,
        evidence: mergeOutcome.conflictMessage ?? "Git merge conflict",
        constraintRule: `Resolve overlapping edits cleanly when integrating ${node.title}.`,
      });
      this.emitLedger(entry);

      if (integrating.attemptCount < integrating.maxAttempts) {
        const childBranches = children.map(c => c.branchName).filter(Boolean).join(", ");
        const conflictPrompt = `${mergeOutcome.conflictMessage}\nUnmerged child branches to merge & verify: ${childBranches}`;
        this.integrationConflicts.set(integrating.id, conflictPrompt);
        const bumped = db.updateNode(integrating.id, { attemptCount: integrating.attemptCount + 1 });
        this.emitNode(bumped);
        this.spawnPulseForNode(run, bumped, "INTEGRATE", { reuseNodeWorktree: true });
      } else {
        const failed = db.updateNode(integrating.id, {
          status: "FAILED",
          summary: mergeOutcome.conflictMessage ?? "Hierarchical branch merge failed.",
          completedAt: new Date().toISOString(),
        });
        this.emitNode(failed);
      }
      return;
    }

    // Run subsystem Oracle on the integrated branch!
    const oracle = await runDeterministicOracle({
      repoPath: run.repoPath,
      worktreePath: integrating.worktreePath,
      baseRef: integrating.baseBranch ?? run.baseBranch,
      contract: { ...integrating.contract, allowedPaths: [] }, // Parent encompasses all child scopes
      timeoutMs: this.options.oracleTimeoutMs,
      worktreeManager,
    });

    if (!oracle.passed) {
      const entry = db.createFalsification(run.id, {
        nodeId: integrating.id,
        source: "ORACLE_FAILURE",
        hypothesis: `Integrated subsystem verification for "${integrating.title}"`,
        evidence: oracle.output.slice(0, 500),
        constraintRule: `Ensure integrated slices on "${integrating.title}" pass \`${oracle.command}\`: ${oracle.output.slice(0, 160)}`,
      });
      this.emitLedger(entry);
      const evt = db.recordEvent({
        runId: run.id,
        nodeId: integrating.id,
        memberId: null,
        kind: "oracle_failed",
        summary: `Subsystem integration Oracle failed on "${integrating.title}" (exit=${oracle.exitCode})`,
        currentWork: null,
        toolName: null,
        decisionAction: "deny",
        tokenDelta: null,
        durationMs: oracle.durationMs,
        errorText: oracle.output,
      });
      this.options.emitEvent({ type: "run.event", runId: run.id, event: evt });

      if (integrating.attemptCount < integrating.maxAttempts) {
        // Fan out parallel disjoint repair slices when the integrated Oracle reveals failures
        // across >= 2 non-overlapping source modules rather than serializing everything into 1 pulse!
        if (
          integrating.attemptCount === 0 &&
          !this.parallelRepairUsedNodes.has(integrating.id) &&
          integrating.worktreePath &&
          existsSync(integrating.worktreePath)
        ) {
          const repairSlices = planParallelRepairSlices({
            worktreePath: integrating.worktreePath,
            oracleOutput: oracle.output,
            verifyCommand: integrating.contract.verifyCommand,
            maxSlices: Math.min(4, Math.max(2, run.maxConcurrency)),
          });
          if (repairSlices.length >= 2) {
            this.parallelRepairUsedNodes.add(integrating.id);
            const reopened = db.updateNode(integrating.id, {
              status: "RUNNING",
              attemptCount: integrating.attemptCount + 1,
              lastOracle: oracle,
            });
            this.emitNode(reopened);
            const repairChildren = this.createChildSlices(
              run,
              reopened,
              repairSlices,
              reopened.contract.interfaceSpec ?? null,
              null,
            );
            const fanEvt = db.recordEvent({
              runId: run.id,
              nodeId: reopened.id,
              memberId: null,
              kind: "node_fissioned",
              summary: `Parallel repair fission: spawned ${repairChildren.length} disjoint repair slice(s) from failing integration suites`,
              currentWork: null,
              toolName: null,
              decisionAction: "allow",
              tokenDelta: null,
              durationMs: null,
            });
            this.options.emitEvent({ type: "run.event", runId: run.id, event: fanEvt });
            this.scheduleTick(run.id);
            return;
          }
        }

        this.integrationConflicts.set(
          integrating.id,
          `Child branches merged cleanly, but integrated Oracle \`${oracle.command}\` failed (exit ${oracle.exitCode}):\n${oracle.output}`,
        );
        const bumped = db.updateNode(integrating.id, {
          attemptCount: integrating.attemptCount + 1,
          lastOracle: oracle,
        });
        this.emitNode(bumped);
        this.spawnPulseForNode(run, bumped, "INTEGRATE", { reuseNodeWorktree: true });
      } else {
        const failed = db.updateNode(integrating.id, {
          status: "FAILED",
          lastOracle: oracle,
          summary: `Integrated verification failed after ${integrating.attemptCount} repair attempts.`,
          completedAt: new Date().toISOString(),
        });
        this.emitNode(failed);
      }
      return;
    }

    const summary = [
      integrating.adjudicationRationale ? `Scheme: ${integrating.adjudicationRationale}` : null,
      `Integrated ${children.length} verified parallel slice(s): ${children.map(c => c.title).join(", ")}.`,
    ].filter(Boolean).join(" — ");

    const completed = db.updateNode(integrating.id, {
      status: "COMPLETED",
      lastOracle: oracle,
      summary,
      completedAt: new Date().toISOString(),
    });
    this.emitNode(completed);
    const evt = db.recordEvent({
      runId: run.id,
      nodeId: completed.id,
      memberId: null,
      kind: "oracle_verified",
      summary: `Integrated ${children.length} slices on "${completed.title}" and verified Oracle.`,
      currentWork: null,
      toolName: null,
      decisionAction: "allow",
      tokenDelta: null,
      durationMs: oracle.durationMs,
    });
    this.options.emitEvent({ type: "run.event", runId: run.id, event: evt });
  }

  private spawnPulseForNode(
    run: TeamRun,
    node: FrontierNode,
    pulseKind: PulseKind,
    opts?: {
      candidateIndex?: number;
      lens?: string;
      hypothesisHint?: string | null;
      reuseNodeWorktree?: boolean;
      hedgedFromMember?: RunMember;
    },
  ): RunMember | null {
    const { db, ptySupervisor, resolveBinary, buildLaunchArgs, issueMemberToken, emitEvent } = this.options;
    const isShadowHedge = Boolean(opts?.hedgedFromMember);

    let selectedProfile = this.selectProfileForPulse(run, node, pulseKind, {
      candidateIndex: opts?.candidateIndex,
      excludeProfileIds: opts?.hedgedFromMember?.profileId
        ? new Set([opts.hedgedFromMember.profileId])
        : undefined,
      preferDifferentCliFrom: opts?.hedgedFromMember?.cliType,
    });

    // When user explicitly selected a lead `cliType` for root FISSION and did not pass calibrated profiles,
    // honor lead `cliType` on attempt 0 if no empirical stats override it yet.
    if (
      pulseKind === "FISSION" &&
      node.depth === 0 &&
      node.attemptCount === 0 &&
      run.profiles.length === 0 &&
      db.listCapabilityStats().length === 0 &&
      resolveBinary(run.cliType)
    ) {
      selectedProfile = {
        id: makeProfileId(run.cliType, run.cliType === "agy" ? resolveSafeAgyModel(null, "high") : null, "high"),
        cliType: run.cliType,
        model: run.cliType === "agy" ? resolveSafeAgyModel(null, "high") : null,
        effort: "high",
        enabled: true,
        costWeight: 1,
      };
    }

    const slotIndex = opts?.candidateIndex ?? (node.orderIndex + node.attemptCount);
    const cliType =
      selectedProfile?.cliType ??
      this.pickCliForSlot(run, slotIndex, opts?.hedgedFromMember?.cliType, pulseKind !== "EXPLORE");
    const effectiveModel =
      cliType === "agy"
        ? (this.options.hasCustomBinaryResolver
            ? (selectedProfile?.model ?? null)
            : resolveSafeAgyModel(selectedProfile?.model, selectedProfile?.effort))
        : (selectedProfile?.model ?? null);
    assertAllowedCliModel(cliType, effectiveModel);
    const effectiveEffort =
      selectedProfile?.effort ??
      recommendedEffortForPulse(pulseKind, node.attemptCount, node.contract.preferredEffort);

    const binaryPath = resolveBinary(cliType);
    if (!binaryPath) return null;

    const baseRef = this.resolveParentBaseBranch(run, node);
    let worktreePath: string;
    let branchName: string | null;

    if (pulseKind === "ADJUDICATE") {
      // Read-only Judge inspects root workspace with zero worktree overhead
      worktreePath = this.ensureRunRepoPath(run);
      branchName = null;
    } else if (!isShadowHedge && opts?.reuseNodeWorktree && node.worktreePath && existsSync(node.worktreePath)) {
      worktreePath = node.worktreePath;
      branchName = node.branchName ?? null;
    } else {
      const label = pulseKind === "EXPLORE"
        ? `or-${node.id.slice(0, 5)}-c${(opts?.candidateIndex ?? 0) + 1}`
        : isShadowHedge
          ? `hedge-${node.id.slice(0, 6)}-a${node.attemptCount + 1}`
          : `${pulseKind.toLowerCase().slice(0, 4)}-${node.id.slice(0, 6)}-a${node.attemptCount + 1}`;
      const created = this.createIsolatedWorktree(run, baseRef, label);
      worktreePath = created.worktreePath;
      branchName = created.branchName;
      if (pulseKind !== "EXPLORE" && !isShadowHedge) {
        const patched = db.updateNode(node.id, {
          baseBranch: baseRef,
          worktreePath,
          branchName,
        });
        this.emitNode(patched);
      }
    }

    const proposals = pulseKind === "ADJUDICATE" ? db.listProposals(run.id, node.id) : [];
    const ledger = db.listFalsifications(run.id);
    const capsule = buildPulseCapsule({
      run,
      node: pulseKind === "ADJUDICATE"
        ? {
            ...node,
            contract: {
              ...node.contract,
              readOnly: true,
              maxToolCalls: Math.min(node.contract.maxToolCalls, 16),
            },
          }
        : node,
      pulseKind,
      lens: opts?.lens ?? null,
      hypothesisHint: opts?.hypothesisHint ?? null,
      proposals,
      ledger,
      installedClis: this.listInstalledClis(),
      conflictContext: this.integrationConflicts.get(node.id) ?? null,
    });

    const pulseName = pulseKind === "EXPLORE"
      ? `${sanitizeSlug(node.title, "or").slice(0, 14)}-c${(opts?.candidateIndex ?? 0) + 1}`
      : isShadowHedge
        ? `hedge-${sanitizeSlug(node.title, "node").slice(0, 14)}`
        : `${pulseKind.toLowerCase()}-${sanitizeSlug(node.title, "node").slice(0, 16)}`;

    let member = db.createMember(run.id, {
      nodeId: node.id,
      pulseKind,
      lens: opts?.lens ?? null,
      name: pulseName,
      role: roleForPulse(pulseKind),
      cliType,
      profileId: selectedProfile?.id ?? makeProfileId(cliType, effectiveModel, effectiveEffort),
      model: effectiveModel,
      effort: effectiveEffort,
      hedgedFromMemberId: opts?.hedgedFromMember?.id ?? null,
      status: "SPAWNING",
      currentWork: truncateWork(
        `${isShadowHedge ? "HEDGE" : pulseKind}: ${node.title}`,
      ) ?? node.title,
      worktreePath,
      branchName,
    });
    issueMemberToken(member.id);

    // Record setupDurationMs (t0) once parallel EXPLORE or IMPLEMENT pulses fan out
    if (run.setupDurationMs == null && (pulseKind === "IMPLEMENT" || (pulseKind === "EXPLORE" && (opts?.candidateIndex ?? 0) > 0))) {
      db.updateRun(run.id, {
        setupDurationMs: Math.max(0, Date.now() - Date.parse(run.createdAt)),
      });
    }

    const config: CliLaunchConfig = {
      cliType,
      binaryPath,
      args: buildLaunchArgs(cliType, member.id, capsule.systemContext),
    };

    try {
      member = ptySupervisor.startPulse(member.id, config, {
        initialPrompt: `${capsule.systemContext}\n\n${capsule.initialPrompt}`,
        sessionContext: capsule.systemContext,
        cwd: worktreePath,
      });
      this.armPulseWatchdog(run, member, pulseKind);
      emitEvent({ type: "member.updated", runId: run.id, member });
      return member;
    } catch (error) {
      const nowIso = new Date().toISOString();
      const errMsg = error instanceof Error ? error.message : "Failed to spawn CLI pulse";
      const failed = db.updateMember(member.id, {
        status: "FAILED",
        pid: null,
        completedAt: nowIso,
        currentWork: errMsg,
      });
      emitEvent({ type: "member.updated", runId: run.id, member: failed });
      const failedNode = db.updateNode(node.id, {
        status: "FAILED",
        summary: errMsg,
        completedAt: nowIso,
      });
      this.emitNode(failedNode);
      return null;
    }
  }

  async submitProposal(
    runId: string,
    nodeId: string,
    req: SubmitProposalRequest,
  ): Promise<SubmitProposalResponse> {
    const { db, worktreeManager, emitEvent } = this.options;
    const run = db.getRun(runId);
    if (!run) throw new NotFoundError("Unknown run");
    const node = db.getNode(nodeId);
    if (!node || node.runId !== runId) throw new NotFoundError("Unknown frontier node");
    if (node.kind !== "OR") {
      throw new RequestError(`Proposals can only be submitted to OR nodes (node is ${node.kind})`, 400);
    }

    const member = req.memberId ? db.getMember(req.memberId) : null;
    if (req.memberId && (!member || member.runId !== runId || member.nodeId !== nodeId)) {
      throw new NotFoundError("Unknown contender on this OR node");
    }
    if (member && this.submittingMembers.has(member.id)) {
      throw new RequestError("Proposal verification is already in progress for this contender", 409);
    }
    const assertOpen = () => {
      const current = db.getNode(nodeId);
      if (!current || current.winningProposalId || ["COMPLETED", "FAILED", "SUPERSEDED"].includes(current.status) ||
        ["COMPLETED", "FAILED", "CANCELLED"].includes(db.getRun(runId)?.status ?? "FAILED")) {
        throw new RequestError("This tournament is closed to proposals", 409);
      }
    };
    assertOpen();
    if (member) this.submittingMembers.add(member.id);
    this.inFlightNodeOps.set(nodeId, (this.inFlightNodeOps.get(nodeId) ?? 0) + 1);
    try {
    const worktreePath = member?.worktreePath ?? null;
    const branchName = member?.branchName ?? null;
    const baseRef = node.baseBranch ?? run.baseBranch;

    let changedFiles: string[] = [];
    let diffSummary: string | null = null;
    let commitSha: string | null = null;

    if (worktreePath && run.repoPath && existsSync(worktreePath) && worktreeManager.isGitRepository(worktreePath)) {
      try {
        const committed = worktreeManager.commitWorktreeChanges(
          run.repoPath,
          worktreePath,
          baseRef,
          `swarm-it: OR spike "${req.title}"`,
        );
        changedFiles = committed.changedFiles;
        diffSummary = committed.diffSummary;
        commitSha = committed.commitSha;
      } catch {
        // Non-fatal if spike made no commits or ran outside git.
      }
    }

    // If this OR node has a locked deterministic verifyCommand (Breakout Tournament!), test it right now!
    const lockedVerify = node.contract.verifyCommand?.trim();
    const oracleResult = lockedVerify && worktreePath
      ? await runDeterministicOracle({
          repoPath: run.repoPath,
          worktreePath,
          baseRef,
          contract: node.contract,
          timeoutMs: this.options.oracleTimeoutMs,
          worktreeManager,
        })
      : null;

    if (this.disposed) {
      return { proposal: {} as NodeProposal, node, fastTrackedWinner: false };
    }

    assertOpen();
    const proposal = db.createProposal(runId, {
      nodeId,
      memberId: member?.id ?? null,
      cliType: req.cliType ?? member?.cliType ?? run.cliType,
      lens: req.lens ?? member?.lens ?? null,
      title: req.title,
      summary: req.summary,
      contractSpec: req.contractSpec ?? null,
      verifyCommand: req.verifyCommand ?? lockedVerify ?? null,
      couplingScore: req.couplingScore ?? null,
      proposedSlices: req.proposedSlices ?? [],
      changedFiles,
      diffSummary,
      worktreePath,
      branchName,
      commitSha,
      oracleResult,
    });
    emitEvent({ type: "proposal.updated", runId, proposal });

    const evt = db.recordEvent({
      runId,
      nodeId,
      memberId: member?.id ?? null,
      kind: "proposal_submitted",
      summary: `Proposal "${proposal.title}" submitted${proposal.lens ? ` (${proposal.lens})` : ""}`,
      currentWork: proposal.title,
      toolName: null,
      decisionAction: "allow",
      tokenDelta: null,
      durationMs: null,
    });
    emitEvent({ type: "run.event", runId, event: evt });

    // Fast-track tournament winner ONLY on internal auto-escalated breakout nodes where the deterministic Oracle IS the sole blocker!
    const allowFirstPassPreemption = Boolean(node.autoEscalated);
    if (allowFirstPassPreemption && lockedVerify && oracleResult?.passed && !node.requireHumanApproval) {
      await this.adjudicateNode(runId, nodeId, {
        memberId: member?.id ?? null,
        winningProposalId: proposal.id,
        rationale: `Fast-tracked tournament winner: passed deterministic Oracle \`${lockedVerify}\`.`,
        critiques: [],
      });
      return {
        proposal: db.getProposal(proposal.id)!,
        node: db.getNode(nodeId)!,
        fastTrackedWinner: true,
      };
    }

    this.maybeArmOrQuorumGrace(run, node);
    return {
      proposal,
      node: db.getNode(nodeId)!,
      fastTrackedWinner: false,
    };
    } finally {
      if (member) this.submittingMembers.delete(member.id);
      const rem = (this.inFlightNodeOps.get(nodeId) ?? 1) - 1;
      if (rem === 0) {
        this.inFlightNodeOps.delete(nodeId);
        // Exit salvage may be the last signal for a run with hedging disabled.
        this.scheduleTick(runId);
      } else this.inFlightNodeOps.set(nodeId, rem);
    }
  }

  async adjudicateNode(
    runId: string,
    nodeId: string,
    req: AdjudicateNodeRequest,
  ): Promise<AdjudicateNodeResponse> {
    const { db, emitEvent } = this.options;
    this.clearQuorumTimer(nodeId);
    const run = db.getRun(runId);
    if (!run) throw new NotFoundError("Unknown run");
    const node = db.getNode(nodeId);
    if (!node || node.runId !== runId) throw new NotFoundError("Unknown frontier node");
    if (node.kind !== "OR") {
      throw new RequestError("Only OR nodes can be adjudicated", 400);
    }

    const proposals = db.listProposals(runId, nodeId);
    const winner = proposals.find(p => p.id === req.winningProposalId);
    if (!winner) {
      throw new NotFoundError(`Unknown proposal "${req.winningProposalId}" on OR node ${nodeId}`);
    }

    const critiqueMap = new Map(req.critiques.map(c => [c.proposalId, c]));
    const recordedLedger: FalsificationEntry[] = [];
    let selectedProposal: NodeProposal = winner;

    for (const p of proposals) {
      const critique = critiqueMap.get(p.id);
      const isWin = p.id === winner.id;
      const updated = db.updateProposal(p.id, {
        status: isWin ? "SELECTED" : "REJECTED",
        ...(critique ? { judgeScore: critique.score, judgeCritique: critique.critique ?? null } : {}),
      });
      emitEvent({ type: "proposal.updated", runId, proposal: updated });
      if (isWin) {
        selectedProposal = updated;
      } else {
        const rejectionReason = critique?.critique?.trim() || `Outscored by "${winner.title}" (${req.rationale})`;
        const entry = db.createFalsification(runId, {
          nodeId,
          memberId: p.memberId,
          source: "OR_REJECTION",
          hypothesis: p.title,
          evidence: rejectionReason,
          constraintRule: `Rejected scheme "${p.title}": ${rejectionReason.slice(0, 180)}`,
        });
        recordedLedger.push(entry);
        this.emitLedger(entry);
      }
    }

    // Mark the adjudicating Judge pulse COMPLETED so it does not turn TERMINATED on cleanup
    if (req.memberId) {
      const judge = db.getMember(req.memberId);
      if (judge && ACTIVE_MEMBER_STATUSES.has(judge.status)) {
        const doneJudge = db.updateMember(judge.id, {
          status: "COMPLETED",
          currentTool: null,
          completedAt: judge.completedAt ?? new Date().toISOString(),
        });
        emitEvent({ type: "member.updated", runId, member: doneJudge });
      }
    }

    // Stop any remaining EXPLORE / ADJUDICATE pulses on this OR node
    this.killActivePulsesOnNode(nodeId, req.memberId ?? undefined);

    // If run was paused for human approval, resume RUNNING!
    if (run.status === "AWAITING_HUMAN") {
      db.updateRun(runId, { status: "RUNNING" });
    }

    const frozenInterface = req.contractSpec ?? selectedProposal.contractSpec ?? node.contract.interfaceSpec ?? null;
    const frozenVerify = req.verifyCommand ?? selectedProposal.verifyCommand ?? node.contract.verifyCommand ?? run.verifyCommand ?? null;
    const slices = req.slices !== undefined ? req.slices : selectedProposal.proposedSlices;

    let updatedNode: FrontierNode;
    let spawnedChildren: FrontierNode[] = [];

    if (slices.length > 0) {
      updatedNode = db.updateNode(nodeId, {
        status: "RUNNING",
        winningProposalId: selectedProposal.id,
        adjudicationRationale: req.rationale,
        branchName: selectedProposal.branchName ?? node.branchName,
        worktreePath: selectedProposal.worktreePath ?? node.worktreePath,
        commitSha: selectedProposal.commitSha ?? node.commitSha,
        contract: {
          ...node.contract,
          interfaceSpec: frozenInterface,
          verifyCommand: frozenVerify,
        },
      });
      this.emitNode(updatedNode);
      spawnedChildren = this.createChildSlices(run, updatedNode, slices, frozenInterface, frozenVerify);
    } else if (selectedProposal.oracleResult?.passed || (!frozenVerify && !node.autoEscalated)) {
      updatedNode = db.updateNode(nodeId, {
        status: "COMPLETED",
        winningProposalId: selectedProposal.id,
        adjudicationRationale: req.rationale,
        branchName: selectedProposal.branchName ?? node.branchName,
        worktreePath: selectedProposal.worktreePath ?? node.worktreePath,
        commitSha: selectedProposal.commitSha ?? node.commitSha,
        lastOracle: selectedProposal.oracleResult ?? node.lastOracle,
        summary: `${selectedProposal.title} — ${req.rationale}`,
        completedAt: new Date().toISOString(),
        contract: {
          ...node.contract,
          interfaceSpec: frozenInterface,
          verifyCommand: frozenVerify,
        },
      });
      this.emitNode(updatedNode);
    } else {
      // Winning scheme has a verifyCommand that still needs a concrete implementation slice
      updatedNode = db.updateNode(nodeId, {
        status: "RUNNING",
        winningProposalId: selectedProposal.id,
        adjudicationRationale: req.rationale,
        branchName: selectedProposal.branchName ?? node.branchName,
        worktreePath: selectedProposal.worktreePath ?? node.worktreePath,
        contract: {
          ...node.contract,
          interfaceSpec: frozenInterface,
          verifyCommand: frozenVerify,
        },
      });
      this.emitNode(updatedNode);
      spawnedChildren = this.createChildSlices(
        run,
        updatedNode,
        [
          {
            key: "implement",
            title: `Implement: ${selectedProposal.title}`,
            prompt: `${selectedProposal.summary}\n\nImplement and pass verification.`,
            allowedPaths: node.contract.allowedPaths,
            forbiddenPaths: node.contract.forbiddenPaths,
            verifyCommand: frozenVerify,
            interfaceSpec: frozenInterface,
            dependsOn: [],
          },
        ],
        frozenInterface,
        frozenVerify,
      );
    }

    const evt = db.recordEvent({
      runId,
      nodeId,
      memberId: req.memberId ?? null,
      kind: "node_adjudicated",
      summary: `Selected "${selectedProposal.title}" (${spawnedChildren.length} AND slice(s) spawned)`,
      currentWork: selectedProposal.title,
      toolName: null,
      decisionAction: "allow",
      tokenDelta: null,
      durationMs: null,
      detail: req.rationale,
    });
    emitEvent({ type: "run.event", runId, event: evt });

    this.scheduleTick(runId);
    return {
      node: db.getNode(nodeId)!,
      winningProposal: selectedProposal,
      spawnedChildren,
      recordedLedger,
    };
  }

  async fissionNode(
    runId: string,
    nodeId: string,
    req: FissionNodeRequest,
  ): Promise<FissionNodeResponse> {
    const { db, worktreeManager, emitEvent } = this.options;
    const run = db.getRun(runId);
    if (!run) throw new NotFoundError("Unknown run");
    const node = db.getNode(nodeId);
    if (!node || node.runId !== runId) throw new NotFoundError("Unknown frontier node");

    const member = req.memberId ? db.getMember(req.memberId) : null;
    const worktreePath = member?.worktreePath ?? node.worktreePath;
    let branchName = member?.branchName ?? node.branchName;
    let commitSha = node.commitSha;

    // Commit any shared interface stubs written during t0 before forking child slices!
    if (worktreePath && run.repoPath && existsSync(worktreePath) && worktreeManager.isGitRepository(worktreePath)) {
      try {
        const committed = worktreeManager.commitWorktreeChanges(
          run.repoPath,
          worktreePath,
          node.baseBranch ?? run.baseBranch,
          `swarm-it: freeze contract on "${node.title}"`,
        );
        commitSha = committed.commitSha;
      } catch {
        // Ignore if nothing to commit.
      }
    }

    const frozenInterface = req.interfaceSpec ?? node.contract.interfaceSpec ?? null;
    const frozenVerify =
      req.verifyCommand ??
      node.contract.verifyCommand ??
      (node.depth === 0 ? run.verifyCommand : null) ??
      null;

    const parentNode = db.updateNode(nodeId, {
      kind: "AND",
      status: "RUNNING",
      worktreePath: worktreePath ?? null,
      branchName: branchName ?? null,
      commitSha: commitSha ?? null,
      contract: {
        ...node.contract,
        interfaceSpec: frozenInterface,
        verifyCommand: frozenVerify,
      },
    });
    this.emitNode(parentNode);

    const children = this.createChildSlices(run, parentNode, req.slices, frozenInterface, frozenVerify);

    const evt = db.recordEvent({
      runId,
      nodeId,
      memberId: req.memberId ?? null,
      kind: "node_fissioned",
      summary: `Fissioned "${parentNode.title}" into ${children.length} orthogonal slice(s)`,
      currentWork: null,
      toolName: null,
      decisionAction: "allow",
      tokenDelta: null,
      durationMs: null,
    });
    emitEvent({ type: "run.event", runId, event: evt });

    if (member && ACTIVE_MEMBER_STATUSES.has(member.status)) {
      const doneArchitect = db.updateMember(member.id, {
        status: "COMPLETED",
        currentTool: null,
        completedAt: member.completedAt ?? new Date().toISOString(),
      });
      emitEvent({ type: "member.updated", runId, member: doneArchitect });
    }
    // Preempt any duplicate/hedged sibling pulse still running on the now-fissioned node!
    this.killActivePulsesOnNode(nodeId, member?.id);

    this.scheduleTick(runId);
    return {
      parentNode: db.getNode(nodeId)!,
      children,
    };
  }

  private createChildSlices(
    run: TeamRun,
    parentNode: FrontierNode,
    slices: readonly ProposedSlice[],
    inheritedInterface: string | null,
    inheritedVerify: string | null,
  ): FrontierNode[] {
    const { db } = this.options;
    const baseBranch = parentNode.branchName ?? parentNode.baseBranch ?? run.baseBranch;
    const created: Array<{ slice: ProposedSlice; node: FrontierNode }> = [];
    const keyToId = new Map<string, string>();

    for (let i = 0; i < slices.length; i++) {
      const slice = slices[i]!;
      const childVerify = slice.verifyCommand !== undefined
        ? slice.verifyCommand
        : (slices.length === 1 || slice.allowedPaths.length === 0 ? inheritedVerify : null);
      const effectiveAllowedPaths =
        slice.allowedPaths.length > 0 ? slice.allowedPaths : parentNode.contract.allowedPaths;
      const sliceDomain = classifyDomain({
        title: slice.title,
        prompt: slice.prompt,
        allowedPaths: effectiveAllowedPaths,
        explicitDomain: slice.domain,
        pulseKind: "IMPLEMENT",
      });
      const child = db.createNode(run.id, {
        parentNodeId: parentNode.id,
        kind: "LEAF",
        status: "PENDING",
        title: slice.title,
        prompt: slice.prompt,
        depth: parentNode.depth + 1,
        orderIndex: i,
        baseBranch,
        contract: {
          interfaceSpec: slice.interfaceSpec ?? inheritedInterface,
          allowedPaths: effectiveAllowedPaths,
          forbiddenPaths: slice.forbiddenPaths.length > 0 ? slice.forbiddenPaths : parentNode.contract.forbiddenPaths,
          verifyCommand: childVerify,
          domain: sliceDomain,
          preferredEffort: slice.effort ?? null,
          readOnly: false,
          maxToolCalls: parentNode.contract.maxToolCalls,
          maxErrorStreak: parentNode.contract.maxErrorStreak,
        },
      });
      created.push({ slice, node: child });
      if (slice.key) keyToId.set(slice.key.toLowerCase(), child.id);
      keyToId.set(slice.title.toLowerCase(), child.id);
      keyToId.set(child.id, child.id);
    }

    const finalized: FrontierNode[] = [];
    for (const { slice, node } of created) {
      const resolvedDeps = slice.dependsOn
        .map(ref => keyToId.get(ref.toLowerCase()) ?? keyToId.get(ref))
        .filter((id): id is string => Boolean(id) && id !== node.id);
      const uniqueDeps = [...new Set(resolvedDeps)];
      const updated = db.updateNode(node.id, {
        dependsOnNodeIds: uniqueDeps,
        status: uniqueDeps.length === 0 ? "READY" : "PENDING",
      });
      this.emitNode(updated);
      finalized.push(updated);
    }
    return finalized;
  }

  async escalateNode(
    runId: string,
    nodeId: string,
    req: EscalateNodeRequest,
  ): Promise<EscalateNodeResponse> {
    const { db, emitEvent } = this.options;
    const run = db.getRun(runId);
    if (!run) throw new NotFoundError("Unknown run");
    const node = db.getNode(nodeId);
    if (!node || node.runId !== runId) throw new NotFoundError("Unknown frontier node");

    const ledgerEntry = db.createFalsification(runId, {
      nodeId,
      memberId: req.memberId ?? null,
      source: "AGENT_REPORT",
      hypothesis: `Direct single-path implementation of "${node.title}"`,
      evidence: req.reason,
      constraintRule: `Escalated "${node.title}": ${req.reason.slice(0, 180)}`,
    });
    this.emitLedger(ledgerEntry);

    this.killActivePulsesOnNode(nodeId, req.memberId ?? undefined);

    const candidateCount = req.candidateCount ?? Math.max(2, Math.min(4, run.candidateCount));
    if (req.hypotheses.length > 0) {
      this.escalationHypotheses.set(nodeId, [...req.hypotheses]);
    }

    const escalated = db.updateNode(nodeId, {
      kind: "OR",
      status: "READY",
      autoEscalated: true,
      candidateCount,
      spawnedCandidates: 0,
      requireHumanApproval: false,
    });
    this.emitNode(escalated);

    const evt = db.recordEvent({
      runId,
      nodeId,
      memberId: req.memberId ?? null,
      kind: "node_escalated",
      summary: `Escalated "${node.title}" into ${candidateCount}-way OR tournament: ${req.reason}`,
      currentWork: null,
      toolName: null,
      decisionAction: "allow",
      tokenDelta: null,
      durationMs: null,
    });
    emitEvent({ type: "run.event", runId, event: evt });

    this.scheduleTick(runId);
    return { node: escalated, ledgerEntry };
  }

  async deliverNode(
    runId: string,
    nodeId: string,
    req: DeliverNodeRequest,
  ): Promise<DeliverNodeResponse> {
    const { db, worktreeManager, emitEvent } = this.options;
    const run = db.getRun(runId);
    if (!run) throw new NotFoundError("Unknown run");
    const node = db.getNode(nodeId);
    if (!node || node.runId !== runId) throw new NotFoundError("Unknown frontier node");

    const member = req.memberId ? db.getMember(req.memberId) : null;
    // Never let an IMPLEMENT pulse prematurely complete a node already delegated via `swarm-it fission`.
    if (
      node.kind === "AND" &&
      member?.pulseKind === "IMPLEMENT" &&
      db.listChildNodes(runId, nodeId).length > 0
    ) {
      const skippedOracle = await runDeterministicOracle({
        repoPath: run.repoPath,
        worktreePath: node.worktreePath ?? run.repoPath,
        baseRef: node.baseBranch ?? run.baseBranch,
        contract: { ...node.contract, verifyCommand: null, allowedPaths: [] },
        timeoutMs: 5000,
      });
      return {
        accepted: false,
        node,
        oracle: {
          ...skippedOracle,
          passed: false,
          exitCode: 409,
          output: "Node was already fissioned into child AND slices; wait for child integration.",
        },
        ledgerEntry: null,
      };
    }

    const worktreePath = member?.worktreePath ?? node.worktreePath ?? run.repoPath;
    const branchName = member?.branchName ?? node.branchName ?? null;
    const baseRef = node.baseBranch ?? run.baseBranch;

    const oracle = await runDeterministicOracle({
      repoPath: run.repoPath,
      worktreePath,
      baseRef,
      contract: node.kind === "AND" ? { ...node.contract, allowedPaths: [] } : node.contract,
      timeoutMs: this.options.oracleTimeoutMs,
      worktreeManager,
    });
    if (this.disposed) {
      return { accepted: false, node, oracle, ledgerEntry: null };
    }

    if (!oracle.passed) {
      this.recordOnlineBanditOutcome(run, node, member, false, false, oracle.output);
      const source = oracle.violatedPaths.length > 0 ? "SCOPE_VIOLATION" : "ORACLE_FAILURE";
      const ledgerEntry = db.createFalsification(runId, {
        nodeId,
        memberId: member?.id ?? null,
        source,
        hypothesis: req.summary,
        evidence: oracle.output.slice(0, 500),
        constraintRule: oracle.violatedPaths.length > 0
          ? `Do not modify out-of-scope files (${oracle.violatedPaths.join(", ")}) on "${node.title}".`
          : `Delivery "${req.summary.slice(0, 80)}" failed Oracle \`${oracle.command}\`: ${oracle.output.slice(0, 160)}`,
      });
      this.emitLedger(ledgerEntry);

      const updatedNode = db.updateNode(nodeId, { lastOracle: oracle });
      this.emitNode(updatedNode);

      const failEvt = db.recordEvent({
        runId,
        nodeId,
        memberId: member?.id ?? null,
        kind: "oracle_failed",
        summary: `Oracle rejected delivery on "${node.title}" (exit=${oracle.exitCode})`,
        currentWork: req.summary,
        toolName: null,
        decisionAction: "deny",
        tokenDelta: null,
        durationMs: oracle.durationMs,
        errorText: oracle.output,
      });
      emitEvent({ type: "run.event", runId, event: failEvt });

      return {
        accepted: false,
        node: updatedNode,
        oracle,
        ledgerEntry,
      };
    }

    // Oracle PASSED! Mark delivering pulse COMPLETED immediately so sibling preemption never marks winner TERMINATED.
    const completedAtIso = new Date().toISOString();
    if (member && ACTIVE_MEMBER_STATUSES.has(member.status)) {
      const doneMember = db.updateMember(member.id, {
        status: "COMPLETED",
        currentTool: null,
        completedAt: member.completedAt ?? completedAtIso,
      });
      emitEvent({ type: "member.updated", runId, member: doneMember });
    }

    // Update online Bandit posterior and commit verified changes cleanly.
    this.recordOnlineBanditOutcome(run, node, member, true, false);
    let commitSha = node.commitSha;
    let changedFiles: string[] = [];
    let diffSummary: string | null = null;
    if (worktreePath && run.repoPath && existsSync(worktreePath) && worktreeManager.isGitRepository(worktreePath)) {
      try {
        const committed = worktreeManager.commitWorktreeChanges(
          run.repoPath,
          worktreePath,
          baseRef,
          `swarm-it: verified "${node.title}"`,
        );
        commitSha = committed.commitSha;
        changedFiles = committed.changedFiles;
        diffSummary = committed.diffSummary;
      } catch {
        // Non-fatal if repo had no uncommitted file diffs.
      }
    }

    // If this delivery came from an OR breakout tournament contender, crown it immediately & preempt siblings!
    if (node.kind === "OR" && db.listChildNodes(runId, nodeId).length === 0) {
      const proposal = db.createProposal(runId, {
        nodeId,
        memberId: member?.id ?? null,
        cliType: member?.cliType ?? run.cliType,
        lens: member?.lens ?? null,
        title: truncateWork(req.summary, 72) ?? node.title,
        summary: req.summary,
        verifyCommand: oracle.command,
        changedFiles,
        diffSummary,
        worktreePath,
        branchName,
        commitSha,
        oracleResult: oracle,
        status: "SELECTED",
      });
      emitEvent({ type: "proposal.updated", runId, proposal });
      this.killActivePulsesOnNode(nodeId, member?.id);

      const completedOr = db.updateNode(nodeId, {
        status: "COMPLETED",
        winningProposalId: proposal.id,
        adjudicationRationale: `First contender to pass deterministic Oracle${oracle.command ? ` \`${oracle.command}\`` : ""}.`,
        worktreePath,
        branchName,
        commitSha,
        lastOracle: oracle,
        summary: req.summary,
        completedAt: new Date().toISOString(),
      });
      this.emitNode(completedOr);

      const okEvt = db.recordEvent({
        runId,
        nodeId,
        memberId: member?.id ?? null,
        kind: "oracle_verified",
        summary: `OR tournament won by "${member?.name ?? "contender"}" — Oracle passed and preempted slower branches`,
        currentWork: req.summary,
        toolName: null,
        decisionAction: "allow",
        tokenDelta: null,
        durationMs: oracle.durationMs,
      });
      emitEvent({ type: "run.event", runId, event: okEvt });

      this.scheduleTick(runId);
      return { accepted: true, node: completedOr, oracle, ledgerEntry: null };
    }

    const completedNode = db.updateNode(nodeId, {
      status: "COMPLETED",
      worktreePath,
      branchName,
      commitSha,
      lastOracle: oracle,
      summary: req.summary,
      completedAt: completedAtIso,
    });
    this.emitNode(completedNode);
    this.killActivePulsesOnNode(nodeId, member?.id);

    const okEvt = db.recordEvent({
      runId,
      nodeId,
      memberId: member?.id ?? null,
      kind: "oracle_verified",
      summary: `Verified "${node.title}"${oracle.command ? ` via \`${oracle.command}\`` : ""}`,
      currentWork: req.summary,
      toolName: null,
      decisionAction: "allow",
      tokenDelta: null,
      durationMs: oracle.durationMs,
    });
    emitEvent({ type: "run.event", runId, event: okEvt });

    this.scheduleTick(runId);
    return { accepted: true, node: completedNode, oracle, ledgerEntry: null };
  }

  private pulseWorktreeHasEdits(run: TeamRun, node: FrontierNode, member: RunMember): boolean {
    const { worktreeManager } = this.options;
    const wt = member.worktreePath;
    if (!wt || !run.repoPath || !existsSync(wt) || !worktreeManager.isGitRepository(wt)) {
      return false;
    }
    try {
      const baseRef = node.baseBranch ?? run.baseBranch;
      return worktreeManager.listChangedFiles(run.repoPath, wt, baseRef).length > 0;
    } catch {
      return false;
    }
  }

  async handlePulseExit(runId: string, memberId: string, exitCode: number): Promise<void> {
    this.clearPulseTimer(memberId);
    if (this.disposed) return;
    const { db, worktreeManager, emitEvent } = this.options;
    const run = db.getRun(runId);
    const member = db.getMember(memberId);
    if (!run || !member || !member.nodeId) {
      if (run && !run.externalRunId) this.emitRun(runId);
      return;
    }
    if (["COMPLETED", "FAILED", "CANCELLED"].includes(run.status)) {
      return;
    }

    const node = db.getNode(member.nodeId);
    if (!node || ["COMPLETED", "FAILED", "SUPERSEDED"].includes(node.status)) {
      this.scheduleTick(runId);
      return;
    }

    const lastMsg = this.lastMessages.get(memberId) ?? member.currentWork;

    // 1. EXPLORE pulse exited or timed out without calling swarm-it propose / deliver:
    //    salvage worktree prototype if it exited 0 OR left concrete edits in its isolated worktree!
    if (member.pulseKind === "EXPLORE") {
      if (this.submittingMembers.has(memberId) || node.winningProposalId) return;
      const existingFromMember = db.listProposals(runId, node.id).some(p => p.memberId === member.id);
      if (
        !existingFromMember &&
        member.status !== "CIRCUIT_BROKEN" &&
        (exitCode === 0 || this.pulseWorktreeHasEdits(run, node, member))
      ) {
        await this.submitProposal(runId, node.id, {
          memberId: member.id,
          cliType: member.cliType,
          lens: member.lens,
          title: `${member.lens ?? member.cliType} Proposal`,
          summary: lastMsg || `Salvaged exploration prototype from ${member.branchName ?? "worktree"}.`,
          proposedSlices: [],
        }).catch(error => {
          // Cancellation or another winner can close the tournament during salvage.
          if (!(error instanceof RequestError && error.statusCode === 409)) throw error;
        });
        return;
      }
      this.scheduleTick(runId);
      return;
    }

    // 2. ADJUDICATE pulse exited without calling swarm-it adjudicate
    if (member.pulseKind === "ADJUDICATE" && node.status === "AWAITING_ADJUDICATION") {
      const proposals = db.listProposals(runId, node.id);
      if (proposals.length > 0 && !node.winningProposalId) {
        const best = [...proposals].sort((a, b) => {
          const passDiff = Number(Boolean(b.oracleResult?.passed)) - Number(Boolean(a.oracleResult?.passed));
          if (passDiff !== 0) return passDiff;
          const perfDiff = extractOracleThroughput(b.oracleResult?.output) - extractOracleThroughput(a.oracleResult?.output);
          if (perfDiff !== 0) return perfDiff;
          const fileDiff = Number(b.changedFiles.length > 0) - Number(a.changedFiles.length > 0);
          if (fileDiff !== 0) return fileDiff;
          return (b.couplingScore ?? 0) - (a.couplingScore ?? 0);
        })[0]!;
        await this.adjudicateNode(runId, node.id, {
          memberId: member.id,
          winningProposalId: best.id,
          rationale: lastMsg || "Auto-selected top proposal after Judge completion.",
          critiques: [],
        });
        return;
      }
      this.scheduleTick(runId);
      return;
    }

    // 3. FISSION pulse exited without calling swarm-it fission -> fallback verify as single-slice delivery
    if (member.pulseKind === "FISSION" && node.kind === "AND" && db.listChildNodes(runId, node.id).length === 0) {
      if (member.status !== "CIRCUIT_BROKEN" && (exitCode === 0 || this.pulseWorktreeHasEdits(run, node, member))) {
        const res = await this.deliverNode(runId, node.id, {
          memberId: member.id,
          summary: lastMsg || `Direct completion of "${node.title}".`,
        });
        if (res.accepted) return;
      }
      await this.handleFailedNodeAttempt(run, node, member, `Fission pulse exited (code ${exitCode}) without valid contract split.`);
      return;
    }

    // 4. IMPLEMENT / INTEGRATE pulse exited or timed out without calling swarm-it deliver:
    //    always gate through hard external Oracle + Scope Audit — NEVER mark COMPLETED blindly!
    if (member.pulseKind === "IMPLEMENT" || member.pulseKind === "INTEGRATE") {
      // CRITICAL: If this IMPLEMENT pulse called `swarm-it fission` before exiting, the node is now
      // an active composite AND parent with child slices. Its exit MUST NOT overwrite the parent
      // node to COMPLETED, or all child slice branches will be orphaned without merging!
      if (
        member.pulseKind === "IMPLEMENT" &&
        node.kind === "AND" &&
        db.listChildNodes(runId, node.id).length > 0
      ) {
        this.scheduleTick(runId);
        return;
      }

      const targetWt = member.worktreePath ?? node.worktreePath ?? run.repoPath;
      const baseRef = node.baseBranch ?? run.baseBranch;
      if (
        member.pulseKind === "IMPLEMENT" &&
        targetWt &&
        run.repoPath &&
        existsSync(targetWt) &&
        worktreeManager.isGitRepository(targetWt) &&
        (node.contract.allowedPaths.length > 0 || node.contract.forbiddenPaths.length > 0)
      ) {
        try {
          worktreeManager.revertOutOfScopeChanges(
            run.repoPath,
            targetWt,
            baseRef,
            node.contract.allowedPaths,
            node.contract.forbiddenPaths,
          );
        } catch {
          // Best-effort out-of-scope cleanup on pulse exit.
        }
      }

      if (member.status !== "CIRCUIT_BROKEN" && (exitCode === 0 || this.pulseWorktreeHasEdits(run, node, member))) {
        // Persist partial integration repairs onto the parent integration branch so progress is never lost!
        if (
          member.pulseKind === "INTEGRATE" &&
          targetWt &&
          run.repoPath &&
          existsSync(targetWt) &&
          worktreeManager.isGitRepository(targetWt)
        ) {
          try {
            const saved = worktreeManager.commitWorktreeChanges(
              run.repoPath,
              targetWt,
              baseRef,
              `swarm-it: integration repair pass #${node.attemptCount} on "${node.title}"`,
            );
            if (saved.committed) {
              db.updateNode(node.id, { commitSha: saved.commitSha });
            }
          } catch {
            // Non-fatal if worktree had nothing new to commit.
          }
        }

        // Still run hard external Oracle + Scope Audit — NEVER mark COMPLETED blindly!
        const oracle = await runDeterministicOracle({
          repoPath: run.repoPath,
          worktreePath: targetWt,
          baseRef,
          contract: node.kind === "AND" ? { ...node.contract, allowedPaths: [] } : node.contract,
          timeoutMs: this.options.oracleTimeoutMs,
          worktreeManager,
        });
        if (this.disposed) return;
        if (oracle.passed) {
          await this.deliverNode(runId, node.id, {
            memberId: member.id,
            summary: lastMsg || `Completed "${node.title}".`,
          });
          return;
        }
        if (member.pulseKind === "INTEGRATE") {
          this.integrationConflicts.set(
            node.id,
            `Previous integration repair pass finished, but Oracle \`${oracle.command}\` still reported failures (exit ${oracle.exitCode}):\n${oracle.output}`,
          );
          db.updateNode(node.id, { lastOracle: oracle });
        }
        // If a sibling speculative hedged racer is still actively running on this node, let it finish!
        const siblingRacers = db
          .listMembers(runId, node.id)
          .filter(m => m.id !== member.id && m.pulseKind === "IMPLEMENT" && ACTIVE_MEMBER_STATUSES.has(m.status));
        if (siblingRacers.length > 0) {
          this.markCliDegraded(runId, member.cliType, member.profileId);
          this.recordOnlineBanditOutcome(run, node, member, false, false, oracle.output);
          this.scheduleTick(runId);
          return;
        }
        await this.handleFailedNodeAttempt(
          run,
          node,
          member,
          `Pulse exited 0 without passing external Oracle (${oracle.command ?? "scope"}): ${oracle.output.slice(0, 260)}`,
        );
        return;
      }

      // If a sibling speculative hedged racer is still actively running on this node, let it finish!
      const survivingRacers = db
        .listMembers(runId, node.id)
        .filter(m => m.id !== member.id && m.pulseKind === "IMPLEMENT" && ACTIVE_MEMBER_STATUSES.has(m.status));
      if (survivingRacers.length > 0) {
        this.markCliDegraded(runId, member.cliType, member.profileId);
        this.recordOnlineBanditOutcome(run, node, member, false, exitCode === 124, `Exited code ${exitCode}`);
        this.scheduleTick(runId);
        return;
      }

      const reason = member.status === "CIRCUIT_BROKEN"
        ? (member.circuitBreakReason ?? "Attention circuit breaker tripped")
        : `Pulse exited with code ${exitCode}`;
      await this.handleFailedNodeAttempt(run, node, member, reason);
      return;
    }

    emitEvent({ type: "member.updated", runId, member });
    this.scheduleTick(runId);
  }

  private async handleFailedNodeAttempt(
    run: TeamRun,
    node: FrontierNode,
    member: RunMember,
    reason: string,
  ): Promise<void> {
    const { db, emitEvent } = this.options;
    const latestNode = db.getNode(node.id);
    if (!latestNode || ["COMPLETED", "FAILED", "SUPERSEDED"].includes(latestNode.status)) return;

    this.markCliDegraded(run.id, member.cliType, member.profileId);
    this.recordOnlineBanditOutcome(run, latestNode, member, false, false, reason);

    // Circuit breaker already records its own falsification entry; avoid duplicating on exit
    if (member.status !== "CIRCUIT_BROKEN") {
      const entry = db.createFalsification(run.id, {
        nodeId: latestNode.id,
        memberId: member.id,
        source: "ORACLE_FAILURE",
        hypothesis: `Attempt ${latestNode.attemptCount + 1} on "${latestNode.title}"`,
        evidence: reason,
        constraintRule: `Attempt ${latestNode.attemptCount + 1} failed on "${latestNode.title}": ${reason.slice(0, 180)}`,
      });
      this.emitLedger(entry);
    }

    const nextAttempt = latestNode.attemptCount + 1;
    if (nextAttempt < latestNode.maxAttempts) {
      // Composite integration node: preserve merged integration worktree & branch across repair passes!
      if (member.pulseKind === "INTEGRATE" && latestNode.worktreePath && latestNode.branchName) {
        const retriedIntegrate = db.updateNode(latestNode.id, {
          attemptCount: nextAttempt,
          status: "INTEGRATING",
        });
        this.emitNode(retriedIntegrate);
        this.spawnPulseForNode(run, retriedIntegrate, "INTEGRATE", { reuseNodeWorktree: true });
        return;
      }

      // Fresh zero-history retry pulse on a clean worktree!
      const retried = db.updateNode(latestNode.id, {
        attemptCount: nextAttempt,
        status: "READY",
        worktreePath: null,
        branchName: null,
      });
      this.emitNode(retried);
      this.scheduleTick(run.id);
      return;
    }

    // Single-path retries exhausted! Auto-escalate LEAF -> competing-hypotheses OR tournament!
    if (latestNode.kind === "LEAF" && !latestNode.autoEscalated && latestNode.depth < 3) {
      const candidateCount = Math.max(2, Math.min(3, run.candidateCount));
      const escalated = db.updateNode(latestNode.id, {
        kind: "OR",
        status: "READY",
        attemptCount: nextAttempt,
        autoEscalated: true,
        candidateCount,
        spawnedCandidates: 0,
        requireHumanApproval: false,
        worktreePath: null,
        branchName: null,
      });
      this.emitNode(escalated);

      const evt = db.recordEvent({
        runId: run.id,
        nodeId: latestNode.id,
        memberId: member.id,
        kind: "node_escalated",
        summary: `Auto-escalated stuck slice "${latestNode.title}" into ${candidateCount}-way OR breakout tournament after ${nextAttempt} failed single-path attempts`,
        currentWork: null,
        toolName: null,
        decisionAction: "allow",
        tokenDelta: null,
        durationMs: null,
      });
      emitEvent({ type: "run.event", runId: run.id, event: evt });
      this.scheduleTick(run.id);
      return;
    }

    const failed = db.updateNode(latestNode.id, {
      attemptCount: nextAttempt,
      status: "FAILED",
      summary: reason,
      completedAt: new Date().toISOString(),
    });
    this.emitNode(failed);
    this.scheduleTick(run.id);
  }

  tripCircuitBreaker(memberId: string, reason: string): void {
    const { db, ptySupervisor, emitEvent } = this.options;
    const member = db.getMember(memberId);
    if (!member || ["COMPLETED", "FAILED", "CIRCUIT_BROKEN", "TERMINATED"].includes(member.status)) {
      return;
    }
    const node = member.nodeId ? db.getNode(member.nodeId) : null;
    const entry = db.createFalsification(member.runId, {
      nodeId: member.nodeId ?? null,
      memberId: member.id,
      source: "CIRCUIT_BREAKER",
      hypothesis: `${member.name} (${member.cliType}) on "${node?.title ?? member.currentWork}"`,
      evidence: reason,
      constraintRule: `Circuit breaker tripped on "${node?.title ?? member.name}": ${reason.slice(0, 180)}`,
    });
    this.emitLedger(entry);

    const evt = db.recordEvent({
      runId: member.runId,
      nodeId: member.nodeId ?? null,
      memberId: member.id,
      kind: "circuit_broken",
      summary: `Circuit breaker terminated ${member.name}: ${reason}`,
      currentWork: member.currentWork,
      toolName: member.currentTool ?? null,
      decisionAction: "deny",
      tokenDelta: null,
      durationMs: null,
      errorText: reason,
    });
    emitEvent({ type: "run.event", runId: member.runId, event: evt });

    if (ptySupervisor.isRunning(memberId)) {
      ptySupervisor.circuitBreak(memberId, reason);
    } else {
      const broken = db.updateMember(memberId, {
        status: "CIRCUIT_BROKEN",
        circuitBreakReason: reason,
        pid: null,
        currentTool: null,
        completedAt: new Date().toISOString(),
      });
      emitEvent({ type: "member.updated", runId: member.runId, member: broken });
      void this.handlePulseExit(member.runId, memberId, 137);
    }
  }

  applyVerifiedResult(runId: string): ApplyRunResultResponse {
    const { db, worktreeManager } = this.options;
    const run = db.getRun(runId);
    if (!run) throw new NotFoundError("Unknown run");
    if (!run.repoPath) {
      throw new RequestError("Run has no workspace repository path", 400);
    }
    const root = run.rootNodeId ? db.getNode(run.rootNodeId) : null;
    if (run.status !== "COMPLETED" || (run.rootNodeId && root?.status !== "COMPLETED") ||
      db.listNodes(runId).some(node => node.status !== "COMPLETED" && node.status !== "SUPERSEDED")) {
      throw new RequestError("Cannot apply an incomplete run. Review the worktree diffs and finish verification first.", 409);
    }
    const branchName = run.integrationBranch ?? root?.branchName;
    if (!branchName) {
      throw new RequestError("Run has no verified integration branch to apply", 400);
    }
    return worktreeManager.applyBranchToWorkspace(
      run.repoPath,
      branchName,
      run.baseBranch,
      root?.baseBranch ?? null,
    );
  }

  private killActivePulsesOnNode(nodeId: string, exceptMemberId?: string): void {
    const { db, ptySupervisor, emitEvent } = this.options;
    const node = db.getNode(nodeId);
    if (!node) return;
    for (const m of db.listMembers(node.runId, nodeId)) {
      if (m.id === exceptMemberId) continue;
      this.clearPulseTimer(m.id);
      if (ptySupervisor.isRunning(m.id)) {
        ptySupervisor.kill(m.id, true);
      } else if (ACTIVE_MEMBER_STATUSES.has(m.status)) {
        const terminated = db.updateMember(m.id, {
          status: "TERMINATED",
          pid: null,
          currentTool: null,
          completedAt: new Date().toISOString(),
        });
        emitEvent({ type: "member.updated", runId: node.runId, member: terminated });
      }
    }
  }

  private killActivePulsesOnSubtree(runId: string, rootNodeId: string): void {
    const all = this.options.db.listNodes(runId);
    const queue = [rootNodeId];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);
      this.killActivePulsesOnNode(id);
      for (const child of all) {
        if (child.parentNodeId === id) queue.push(child.id);
      }
    }
  }
}

function pulseReusesNodeBranch(node: FrontierNode): boolean {
  return node.status === "INTEGRATING";
}
