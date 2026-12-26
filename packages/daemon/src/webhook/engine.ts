import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_MAILBOX_HOPS, WebhookRequestSchema, type LifecycleState, type NormalizedHookEvent,
  type Task, type TeamMember, type WebhookDecision, type WsEventEnvelope,
} from "@swarm-it/protocol";
import type { AdapterRegistry } from "../adapters/index.js";
import type { DagScheduler, MailboxService } from "../dag/index.js";
import type { SwarmDatabase } from "../db/index.js";
import type { PathGuard } from "../guards/index.js";
import { runCommand } from "../pty/command.js";
import type { GitOptions } from "../worktree/index.js";

export class NotFoundError extends Error {
  readonly statusCode = 404;
}

export class UnauthorizedError extends Error {
  readonly statusCode = 401;
  constructor() { super("Invalid or missing webhook token"); }
}

export function verifyBearerToken(expectedToken: string, authHeader?: string): boolean {
  const provided = /^Bearer ([^\s]+)$/i.exec(authHeader ?? "")?.[1];
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return !!expectedToken && !!provided && timingSafeEqual(digest(expectedToken), digest(provided));
}

export interface WebhookEngineOptions {
  db: SwarmDatabase;
  adapters: AdapterRegistry;
  pathGuard: PathGuard;
  dagScheduler: DagScheduler;
  mailboxService: MailboxService;
  emitEvent: (event: WsEventEnvelope) => void;
  gitOptions?: GitOptions;
  verifyCommandTimeoutMs?: number;
}

type Collector = { token: string; onEvent: (event: NormalizedHookEvent) => void };
const allow = (): WebhookDecision => ({ action: "allow" });
const resume = (reason: string): WebhookDecision => ({ action: "continue", reason, injectMessage: reason });
const terminal = (state: LifecycleState) => ["TERMINATED", "CRASHED", "ESCALATED"].includes(state);

export class WebhookEngine {
  private readonly tokens = new Map<string, string>();
  private readonly collectors = new Map<string, Collector>();

  constructor(private readonly options: WebhookEngineOptions) {}

  issueToken(id: string) {
    const token = randomBytes(32).toString("hex");
    this.setToken(id, token);
    return token;
  }

  getToken(id: string) { return this.tokens.get(id); }
  setToken(id: string, token: string) { this.tokens.set(id, token); }
  revokeToken(id: string) { this.tokens.delete(id); }

  registerProbeCollector(id: string, token: string, onEvent: Collector["onEvent"]) {
    const collector = { token, onEvent };
    this.collectors.set(id, collector);
    return () => {
      if (this.collectors.get(id) === collector) this.collectors.delete(id);
    };
  }

  async handleWebhook(id: string, authHeader: string | undefined, rawBody: unknown): Promise<WebhookDecision> {
    const { db, adapters, emitEvent } = this.options;
    const collector = this.collectors.get(id);
    const member = collector ? null : db.getMember(id);
    if (!collector && !member) throw new NotFoundError("Unknown member: " + id);
    const token = collector?.token ?? this.getToken(id);
    if (!token || !verifyBearerToken(token, authHeader)) throw new UnauthorizedError();
    const request = WebhookRequestSchema.parse(rawBody);
    const event = adapters.get(request.cliType).normalizeEvent(request.rawPayload);
    if (!event) return allow();
    if (collector) {
      collector.onEvent(event);
      return allow();
    }
    if (!member) throw new NotFoundError("Unknown member: " + id);
    const start = Date.now();
    const { teamId, lifecycleState: stateBefore } = member;
    let boundaryViolation = false;
    let decision = allow();
    // Late hooks must never revive a stopped worker or race a pending gate.
    const canAdvance = !terminal(stateBefore) && stateBefore !== "VERIFYING_STOP";
    const ending = event.kind === "session_end" || event.kind === "interrupt";
    if (event.kind === "pre_tool_use" && terminal(stateBefore)) {
      decision = { action: "deny", reason: "Member is " + stateBefore };
    } else if (canAdvance || event.kind === "pre_tool_use" || (ending && !terminal(stateBefore))) {
      const task = event.kind === "pre_tool_use" || event.kind === "post_tool_use" || event.kind === "stop"
        ? db.listTasks(teamId).find(t => t.assigneeMemberId === id && t.status === "IN_PROGRESS")
        : undefined;
      switch (event.kind) {
        case "session_start":
          this.transition(member, stateBefore === "SPAWNING" ? "READY" : stateBefore, {
            nativeSessionId: event.nativeSessionId ?? member.nativeSessionId,
            transcriptPath: event.transcriptPath ?? member.transcriptPath,
          });
          break;
        case "turn_start":
          if (["SPAWNING", "READY", "IDLE"].includes(stateBefore)) this.transition(member, "WORKING");
          break;
        case "pre_tool_use": {
          const guard = this.options.pathGuard.evaluatePreToolUse({
            role: member.role, tier: db.getProfile(member.profileId)!.tier,
            allowedPaths: task?.allowedPaths ?? [], worktreePath: member.worktreePath ?? db.getTeam(teamId)!.repoPath,
            cliType: event.cliType, toolName: event.toolName, toolInput: event.toolInput,
          });
          if (!guard.allowed) {
            boundaryViolation = true;
            decision = { action: "deny", reason: guard.reason };
          } else if (canAdvance) {
            this.transition(member, event.reviewOnly ? "WORKING" : "TOOL_ACTIVE");
          }
          break;
        }
        case "post_tool_use": {
          const count = !event.error ? 0 : member.lastErrorToolName === event.toolName ? member.toolErrorCount + 1 : 1;
          const patch = {
            toolErrorCount: count, lastErrorToolName: event.error ? event.toolName : null,
            lastError: event.error ?? null,
          };
          if (count >= 3) {
            this.escalate(member, task, event.toolName + " failed three times: " + event.error, patch);
          } else {
            this.transition(member, stateBefore === "TOOL_ACTIVE" ? "WORKING" : stateBefore, patch);
          }
          break;
        }
        case "stop":
          ({ decision, boundaryViolation } = await this.stop(member, task, event));
          break;
        case "session_end":
        case "interrupt":
          this.transition(member, "IDLE");
          break;
      }
    }
    const latest = db.getMember(id);
    if (!latest) return decision;
    const record = db.recordLifecycleEvent({
      memberId: id, teamId, eventKind: event.kind, stateBefore, stateAfter: latest.lifecycleState,
      decisionAction: decision.action, boundaryViolation, durationMs: Date.now() - start,
    });
    emitEvent({ type: "webhook.received", teamId, memberId: id, kind: event.kind, decision, timestamp: record.createdAt });
    return decision;
  }

  private transition(member: TeamMember, state: LifecycleState, patch: Partial<TeamMember> = {}) {
    const next = this.options.db.updateMember(member.id, { ...patch, lifecycleState: state });
    if (member.lifecycleState !== state) {
      this.options.emitEvent({
        type: "member.state_changed", teamId: member.teamId, memberId: member.id,
        previousState: member.lifecycleState, nextState: state, member: next,
      });
    }
    return next;
  }

  private taskUpdated(task: Task) {
    this.options.emitEvent({ type: "task.updated", teamId: task.teamId, task });
  }

  private escalate(member: TeamMember, task: Task | undefined, reason: string, patch: Partial<TeamMember> = {}) {
    const next = this.transition(member, "ESCALATED", { ...patch, lastError: reason });
    if (task) this.taskUpdated(this.options.db.updateTask(task.id, { status: "ESCALATED" }));
    this.options.emitEvent({
      type: "member.escalated", teamId: member.teamId, memberId: member.id,
      taskId: task?.id, reason, strikeCount: next.strikeCount,
    });
  }

  private async verify(member: TeamMember, task: Task) {
    const { db, pathGuard, gitOptions, verifyCommandTimeoutMs = 30_000 } = this.options;
    const team = db.getTeam(member.teamId)!;
    const path = member.worktreePath;
    const failures: string[] = [];
    let boundaryViolation = false;
    if (path && existsSync(join(path, ".git"))) {
      try {
        const check = pathGuard.verifyWorktreePaths(path, team.baseBranch, task.allowedPaths, gitOptions);
        if (!check.valid) {
          boundaryViolation = true;
          failures.push("Outside allowedPaths: " + check.violations.join(", "));
        }
      } catch (error) {
        failures.push("Worktree verification failed: " + String(error));
      }
    }
    if (task.verifyCommand?.trim()) {
      try {
        await runCommand("sh", ["-c", task.verifyCommand], path ?? team.repoPath,
          { ...process.env, ...gitOptions?.env }, AbortSignal.timeout(verifyCommandTimeoutMs));
      } catch (error) {
        failures.push("verifyCommand failed: " + String(error));
      }
    }
    return { failure: failures.join("\n"), boundaryViolation };
  }

  private async stop(
    member: TeamMember, task: Task | undefined, event: Extract<NormalizedHookEvent, { kind: "stop" }>,
  ) {
    const { db, dagScheduler, mailboxService } = this.options;
    const { id, teamId, continuationCount } = member;
    const done = { decision: allow(), boundaryViolation: false };
    if (event.terminationReason !== undefined && event.terminationReason !== "NO_TOOL_CALL") {
      this.transition(member, "IDLE", { lastError: event.error ?? event.terminationReason });
      return done;
    }
    if (continuationCount >= member.maxContinuationTurns) {
      if (task) this.escalate(member, task, "Maximum continuation turns reached");
      else this.transition(member, "IDLE");
      return done;
    }
    if (task) {
      member = this.transition(member, "VERIFYING_STOP");
      const { failure, boundaryViolation } = await this.verify(member, task);
      // A kill, handoff or manual reassignment may have occurred during verification.
      if (db.getMember(id)?.lifecycleState !== "VERIFYING_STOP") return done;
      const current = db.getTask(task.id);
      if (current?.status !== "IN_PROGRESS" || current.assigneeMemberId !== id) {
        this.transition(member, "IDLE");
        return done;
      }
      if (failure) {
        const strikeCount = member.strikeCount + 1;
        db.markTaskStrike(task.id);
        if (strikeCount >= 2) {
          this.escalate(member, task, failure, { strikeCount });
          return { decision: allow(), boundaryViolation };
        }
        this.transition(member, "WORKING", {
          strikeCount, continuationCount: continuationCount + 1, lastError: failure,
        });
        return { decision: resume(failure), boundaryViolation };
      }
      this.taskUpdated(db.updateTask(task.id, {
        status: "DONE", resultSummary: event.lastAssistantMessage ?? current.resultSummary,
      }));
      member = db.updateMember(id, { strikeCount: 0, lastError: null });
      for (const ready of dagScheduler.resolveReadyTasks(teamId)) this.taskUpdated(ready);
    }
    const message = mailboxService.listMessages(teamId, id)
      .find(m => !m.deliveredAt && m.hopCount <= MAX_MAILBOX_HOPS);
    if (message) {
      mailboxService.markDelivered(message.id);
      this.transition(member, "WORKING", { continuationCount: continuationCount + 1 });
      return { decision: resume(message.content), boundaryViolation: false };
    }
    this.transition(member, "IDLE");
    return done;
  }
}
