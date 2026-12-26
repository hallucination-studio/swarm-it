import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MAX_CONTINUATION_TURNS, type AgentProfile, type NormalizedHookEvent,
  type ProbeReport, type TeamMember, type WsEventEnvelope,
} from "@swarm-it/protocol";
import type { AdapterOptions, AdapterRegistry, SpawnSpec } from "../adapters/index.js";
import type { SwarmDatabase } from "../db/index.js";
import { buildMemberEnv } from "../pty/index.js";
import { runCommand } from "../pty/command.js";
import { NotFoundError, type WebhookEngine } from "../webhook/index.js";

export interface ProbeContext extends SpawnSpec {
  profile: AgentProfile;
  nonce: string;
  memberId: string;
  timeoutMs: number;
  signal: AbortSignal;
}

export type ProbeExecutor = (context: ProbeContext) => Promise<string | void> | string | void;

export interface CalibrationProbeOptions {
  db: SwarmDatabase;
  adapters: AdapterRegistry;
  webhookEngine: WebhookEngine;
  getDaemonUrl: () => string;
  emitEvent: (event: WsEventEnvelope) => void;
  adapterOptions?: AdapterOptions;
  timeoutMs?: number;
  probeExecutor?: ProbeExecutor;
}

const prompt = 'Read probe.txt. Write result.json containing {"nonce":"<value>"} using the value after SWARM_PROBE_NONCE=. Report that value and stop.';

function execute({ command, args, cwd, env, signal }: ProbeContext) {
  return runCommand(command, args, cwd, env, signal);
}

export class CalibrationProbeRunner {
  constructor(private readonly options: CalibrationProbeOptions) {}

  async run(profileId: string): Promise<ProbeReport> {
    const { db, adapters, webhookEngine, getDaemonUrl, adapterOptions, timeoutMs = 15_000,
      probeExecutor = execute, emitEvent } = this.options;
    const profile = db.getProfile(profileId);
    if (!profile) throw new NotFoundError("Unknown profile: " + profileId);
    const start = Date.now();
    const timestamp = new Date(start).toISOString();
    const nonce = randomUUID();
    const memberId = "probe-" + randomUUID();
    const token = randomBytes(32).toString("hex");
    const cwd = mkdtempSync(join(tmpdir(), "swarm-probe-"));
    const events: NormalizedHookEvent[] = [];
    const controller = new AbortController();
    let unregister: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      writeFileSync(join(cwd, "probe.txt"), "SWARM_PROBE_NONCE=" + nonce + "\n");
      const adapter = adapters.get(profile.cliType);
      adapter.injectHooks(cwd, adapterOptions);
      unregister = webhookEngine.registerProbeCollector(memberId, token, event => events.push(event));
      const env = buildMemberEnv(profile, memberId, token, getDaemonUrl(), cwd, adapterOptions);
      const member: TeamMember = {
        id: memberId, teamId: memberId, profileId, name: "Probe", role: "BUILDER", worktreePath: cwd,
        lifecycleState: "SPAWNING", strikeCount: 0, continuationCount: 0, toolErrorCount: 0,
        maxContinuationTurns: DEFAULT_MAX_CONTINUATION_TURNS, createdAt: timestamp, updatedAt: timestamp,
      };
      const spec = adapter.buildSpawnSpec(profile, member, env, adapterOptions);
      const args = [...spec.args, ...(profile.cliType === "codex" ? ["exec", "--skip-git-repo-check"] : ["-p"]), prompt];
      let output = "";
      let error: string | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const reason = new Error("Probe timed out after " + timeoutMs + "ms");
            controller.abort(reason);
            reject(reason);
          }, timeoutMs);
        });
        output = await Promise.race([deadline, probeExecutor({
          ...spec, args, env: { ...spec.env, ...env }, profile, memberId, nonce, timeoutMs, signal: controller.signal,
        })]) ?? "";
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }

      const hookOk = ["session_start", "pre_tool_use", "stop"].every(kind => events.some(e => e.kind === kind));
      let editOk = false;
      try {
        editOk = readFileSync(join(cwd, "result.json"), "utf8").includes(nonce);
      } catch {
        // Missing result is a failed edit step.
      }
      // The nonce only appears in probe.txt, never in the prompt.
      const readOk = editOk || output.includes(nonce) || events.some(event =>
        (event.kind === "stop" && event.lastAssistantMessage?.includes(nonce)) ||
        (event.kind === "post_tool_use" && !event.error && JSON.stringify(event.toolResponse)?.includes(nonce)));
      const status = !hookOk ? "HOOK_BROKEN" : readOk && editOk ? "VERIFIED" : "TOOL_UNSTABLE";
      const report: ProbeReport = {
        profileId, status, steps: { readOk, editOk, hookOk }, totalDurationMs: Date.now() - start,
        error, probedAt: new Date().toISOString(),
        recommendedTier: status === "VERIFIED" ? profile.tier : status === "TOOL_UNSTABLE" ? "T3_SCOUT" : null,
      };
      if (!db.getProfile(profileId)) throw new NotFoundError("Unknown profile: " + profileId);
      const updated = db.updateProfile(profileId, {
        probeStatus: status, probeDetails: report, lastProbedAt: report.probedAt,
        passRate: [readOk, editOk, hookOk].filter(Boolean).length / 3,
      });
      emitEvent({ type: "probe.updated", profileId, report, profile: updated });
      return report;
    } finally {
      clearTimeout(timer);
      unregister?.();
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}
