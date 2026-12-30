import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { spawn, type IPty } from "node-pty";
import type { RunMember, TeamRun } from "@swarm-it/protocol";
import type { AdapterOptions, AdapterRegistry, CliLaunchConfig } from "../adapters/index.js";
import { shimFile } from "../adapters/types.js";
import type { SwarmDatabase } from "../db/index.js";
import { OutputRingBuffer } from "./ring-buffer.js";

function isPosixShell(command: string): boolean {
  return ["sh", "bash", "zsh", "dash"].includes(basename(command));
}

export function ensureNodePtySpawnHelperExecutable() {
  const root = dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
  const helper = join(root, "prebuilds", process.platform + "-" + process.arch, "spawn-helper");
  if (existsSync(helper) && (statSync(helper).mode & 0o111) === 0) chmodSync(helper, 0o755);
}

export function buildMemberEnv(
  config: CliLaunchConfig,
  member: Pick<RunMember, "id" | "runId"> & {
    name?: string;
    nodeId?: string | null;
    pulseKind?: string | null;
    lens?: string | null;
    nativeSessionId?: string | null;
  },
  token: string,
  url: string,
  cwd: string,
  options?: AdapterOptions,
): NodeJS.ProcessEnv {
  const env = { ...process.env, ...(config.env ?? {}) };
  const bins = new Set<string>();
  const binaryPath = config.binaryPath ?? config.cliType;
  if (dirname(binaryPath) !== ".") bins.add(dirname(resolve(cwd, binaryPath)));
  for (let dir of [import.meta.dirname, resolve(cwd)]) {
    while (dir !== dirname(dir)) {
      const bin = join(dir, "node_modules", ".bin");
      if (existsSync(bin)) bins.add(bin);
      dir = dirname(dir);
    }
  }
  const resolvedShimCli = resolve(options?.shimCliPath ?? shimFile("dist/cli.js"));
  bins.add(dirname(resolvedShimCli));
  const base = url.replace(/\/+$/, "");
  return {
    ...env,
    PATH: [...bins, env.PATH].filter(Boolean).join(delimiter),
    SWARM_WEBHOOK_URL: base + "/api/webhooks/lifecycle/" + member.id,
    SWARM_DAEMON_URL: base,
    SWARM_RUN_ID: member.runId,
    ...(member.nodeId ? { SWARM_NODE_ID: member.nodeId } : {}),
    ...(member.pulseKind ? { SWARM_PULSE_KIND: member.pulseKind } : {}),
    ...(member.lens ? { SWARM_PULSE_LENS: member.lens } : {}),
    SWARM_MEMBER_ID: member.id,
    SWARM_SESSION_ID: member.nativeSessionId?.trim() || member.id,
    ...(member.name ? { SWARM_MEMBER_NAME: member.name } : {}),
    SWARM_SHIM_CLI: resolvedShimCli,
    SWARM_STOP_TIMEOUT_MS: env.SWARM_STOP_TIMEOUT_MS ?? "60000",
    SWARM_TOKEN: token,
    SWARM_CLI_TYPE: config.cliType,
  };
}

export interface PtySupervisorOptions {
  db: SwarmDatabase;
  adapters: AdapterRegistry;
  getDaemonUrl: () => string;
  getMemberToken: (memberId: string) => string | undefined;
  onPtyData?: (runId: string, memberId: string, chunk: string) => void;
  onMemberUpdated?: (member: RunMember) => void;
  onRunUpdated?: (run: TeamRun) => void;
  onMemberExited?: (runId: string, memberId: string, exitCode: number) => void;
  adapterOptions?: AdapterOptions;
  ptySpawn?: typeof spawn;
}

export class PtyConflictError extends Error {}

interface PtyBatch {
  runId: string;
  chunks: string[];
  bytes: number;
  timer: NodeJS.Timeout;
}

export class PtySupervisor {
  private readonly handles = new Map<string, IPty>();
  private readonly buffers = new Map<string, OutputRingBuffer>();
  private readonly memberRunIds = new Map<string, string>();
  private readonly pendingBatches = new Map<string, PtyBatch>();
  private readonly initialPrompts = new Map<string, string>();
  private readonly sessionContexts = new Map<string, string>();
  private readonly configs = new Map<string, CliLaunchConfig>();
  private readonly workDirs = new Map<string, string>();

  constructor(private readonly options: PtySupervisorOptions) {}

  isRunning(id: string) {
    return this.handles.has(id);
  }

  hasLaunchConfig(id: string) {
    return this.configs.has(id);
  }

  getInitialPrompt(id: string): string | undefined {
    return this.initialPrompts.get(id);
  }

  getSessionContext(id: string): string | undefined {
    return this.sessionContexts.get(id);
  }

  getBuffer(id: string) {
    let buffer = this.buffers.get(id);
    if (!buffer) this.buffers.set(id, (buffer = new OutputRingBuffer()));
    return buffer;
  }

  listBufferedMembers(runId?: string): Array<{ runId: string; memberId: string; output: string }> {
    const members = [];
    for (const [memberId, buffer] of this.buffers) {
      const memberRunId = this.memberRunIds.get(memberId);
      if (memberRunId === undefined || (runId !== undefined && memberRunId !== runId)) continue;
      if (buffer.byteLength > 0) {
        members.push({ runId: memberRunId, memberId, output: buffer.getSnapshot() });
      }
    }
    return members;
  }

  private batchPtyData(runId: string, id: string, chunk: string) {
    if (!this.options.onPtyData) return;
    let batch = this.pendingBatches.get(id);
    if (!batch) {
      const timer = setTimeout(() => this.flushPtyBatch(id), 16);
      timer.unref?.();
      batch = { runId, chunks: [], bytes: 0, timer };
      this.pendingBatches.set(id, batch);
    }
    batch.chunks.push(chunk);
    batch.bytes += Buffer.byteLength(chunk);
    if (batch.bytes >= 16 * 1024) this.flushPtyBatch(id);
  }

  private flushPtyBatch(id: string) {
    const batch = this.pendingBatches.get(id);
    if (!batch) return;
    clearTimeout(batch.timer);
    this.pendingBatches.delete(id);
    this.options.onPtyData?.(batch.runId, id, batch.chunks.join(""));
  }

  flushPendingPtyData(runId?: string) {
    for (const [id, batch] of this.pendingBatches) {
      if (runId === undefined || batch.runId === runId) this.flushPtyBatch(id);
    }
  }

  private member(id: string) {
    const member = this.options.db.getMember(id);
    if (!member) throw new Error("Unknown member: " + id);
    return member;
  }

  private updateMemberAndRun(
    member: RunMember,
    patch: Parameters<SwarmDatabase["updateMember"]>[1],
  ): RunMember {
    const next = this.options.db.updateMember(member.id, patch);
    const run = this.options.db.recomputeRunStats(member.runId);
    this.options.onMemberUpdated?.(next);
    this.options.onRunUpdated?.(run);
    return next;
  }

  startPulse(
    id: string,
    config?: CliLaunchConfig,
    options?: { initialPrompt?: string; sessionContext?: string; cwd?: string },
  ): RunMember {
    return this.startRunLead(id, config, options);
  }

  startRunLead(
    id: string,
    config?: CliLaunchConfig,
    options?: { initialPrompt?: string; sessionContext?: string; cwd?: string },
  ): RunMember {
    if (this.isRunning(id)) throw new PtyConflictError("Member is already running");
    const member = this.member(id);
    const resolvedConfig: CliLaunchConfig = config ?? this.configs.get(id) ?? { cliType: member.cliType };
    const initialPrompt = options?.initialPrompt;
    if (resolvedConfig.cliType === "codex" && (resolvedConfig.args ?? []).includes("exec") && !initialPrompt?.trim()) {
      throw new PtyConflictError("Non-interactive exec config requires an initial prompt");
    }
    return this.launch(member, resolvedConfig, {
      initialPrompt,
      sessionContext: options?.sessionContext,
      markActive: initialPrompt !== undefined,
      cwd: options?.cwd,
    });
  }

  private launch(
    member: RunMember,
    config: CliLaunchConfig,
    launchOptions?: { initialPrompt?: string; sessionContext?: string; markActive?: boolean; cwd?: string },
  ): RunMember {
    const { db, adapters, getMemberToken, getDaemonUrl, adapterOptions, ptySpawn = spawn } = this.options;
    const { id, runId } = member;
    const run = db.getRun(runId);
    const token = getMemberToken(id);
    if (!run || !token) throw new Error("Missing run or webhook token");
    const cwd = launchOptions?.cwd ?? member.worktreePath ?? this.workDirs.get(id) ?? run.repoPath ?? process.cwd();
    this.workDirs.set(id, cwd);
    const mounted: RunMember = { ...member, worktreePath: cwd };
    const adapter = adapters.get(config.cliType);
    adapter.injectHooks(cwd, adapterOptions);
    this.configs.set(id, config);
    const env = buildMemberEnv(config, member, token, getDaemonUrl(), cwd, adapterOptions);
    const initialPrompt = launchOptions?.initialPrompt;
    if (initialPrompt !== undefined) {
      this.initialPrompts.set(id, initialPrompt);
      env.SWARM_INITIAL_PROMPT = initialPrompt;
    } else {
      this.initialPrompts.delete(id);
    }
    if (launchOptions?.sessionContext !== undefined) {
      this.sessionContexts.set(id, launchOptions.sessionContext);
    } else {
      this.sessionContexts.delete(id);
    }

    const spec = adapter.buildSpawnSpec(config, mounted, env, adapterOptions);
    let initialStdinPayload: string | undefined;
    if (initialPrompt !== undefined && !isPosixShell(spec.command)) {
      switch (config.cliType) {
        case "codex":
          spec.args = [...spec.args, initialPrompt];
          break;
        case "agy":
          spec.args = [...spec.args, "-p", initialPrompt];
          break;
        case "dsh":
          spec.args = [...spec.args, initialPrompt];
          break;
        case "pi":
          if ((config.args ?? []).some(a => a === "-p" || a === "--print")) {
            spec.args = [...spec.args, initialPrompt];
          } else {
            initialStdinPayload = JSON.stringify({ type: "prompt", message: initialPrompt }) + "\n";
          }
          break;
        case "generic":
          spec.args = [...spec.args, initialPrompt];
          break;
      }
    }

    ensureNodePtySpawnHelperExecutable();
    const pty = ptySpawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...env, ...spec.env },
      name: "xterm-256color",
      cols: 120,
      rows: 36,
    });
    this.handles.set(id, pty);
    this.memberRunIds.set(id, runId);
    pty.onData(chunk => {
      if (this.handles.get(id) !== pty) return;
      this.getBuffer(id).append(chunk);
      this.batchPtyData(runId, id, chunk);
    });
    pty.onExit(({ exitCode }) => {
      if (this.handles.get(id) !== pty) return;
      this.flushPtyBatch(id);
      this.handles.delete(id);
      this.initialPrompts.delete(id);
      this.sessionContexts.delete(id);
      const latest = db.getMember(id);
      if (!latest) return;
      const nowIso = new Date().toISOString();
      const terminal = ["COMPLETED", "FAILED", "CIRCUIT_BROKEN", "TERMINATED"].includes(latest.status);
      this.updateMemberAndRun(
        latest,
        terminal
          ? { pid: null }
          : {
              pid: null,
              currentTool: null,
              status: exitCode === 0 ? "COMPLETED" : "FAILED",
              completedAt: latest.completedAt ?? nowIso,
            },
      );
      this.options.onMemberExited?.(runId, id, exitCode);
    });

    const restarting = ["COMPLETED", "FAILED", "CIRCUIT_BROKEN", "TERMINATED"].includes(member.status);
    const next = this.updateMemberAndRun(member, {
      pid: pty.pid,
      completedAt: null,
      status: launchOptions?.markActive ? "ACTIVE" : restarting ? "SPAWNING" : member.status,
    });
    if (initialStdinPayload !== undefined) pty.write(initialStdinPayload);
    return next;
  }

  private active(id: string) {
    const pty = this.handles.get(id);
    if (!pty) throw new PtyConflictError("Member has no active terminal");
    return pty;
  }

  write(id: string, data: string) {
    this.active(id).write(data);
  }

  resize(id: string, cols: number, rows: number) {
    this.active(id).resize(cols, rows);
  }

  private terminatePty(pty: IPty | undefined, immediate = false): void {
    if (!pty) return;
    const isRealPty = !this.options.ptySpawn;
    const pid = pty.pid;
    if (isRealPty && typeof pid === "number" && pid > 0) {
      const sig = immediate ? "SIGKILL" : "SIGTERM";
      try {
        process.kill(-pid, sig);
      } catch {
        // Process group may already have exited.
      }
    }
    try {
      pty.kill();
    } catch {
      // Handle may already be closed.
    }
    if (isRealPty && typeof pid === "number" && pid > 0) {
      if (immediate) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      } else {
        const hardKill = setTimeout(() => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Already exited.
          }
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }, 500);
        hardKill.unref?.();
      }
    }
  }

  circuitBreak(id: string, reason: string): RunMember {
    this.flushPtyBatch(id);
    const pty = this.handles.get(id);
    const member = this.member(id);
    const next = this.updateMemberAndRun(member, {
      pid: null,
      currentTool: null,
      status: "CIRCUIT_BROKEN",
      circuitBreakReason: reason,
      completedAt: member.completedAt ?? new Date().toISOString(),
    });
    this.handles.delete(id);
    this.initialPrompts.delete(id);
    this.sessionContexts.delete(id);
    this.terminatePty(pty);
    this.options.onMemberExited?.(member.runId, id, 137);
    return next;
  }

  kill(id: string, immediate = false): RunMember {
    this.flushPtyBatch(id);
    const pty = this.handles.get(id);
    const member = this.member(id);
    const terminal = ["COMPLETED", "FAILED", "CIRCUIT_BROKEN", "TERMINATED"].includes(member.status);
    if (!pty && terminal) return member;
    const next = this.updateMemberAndRun(member, {
      pid: null,
      currentTool: null,
      status: terminal ? member.status : "TERMINATED",
      completedAt: member.completedAt ?? new Date().toISOString(),
    });
    this.handles.delete(id);
    this.initialPrompts.delete(id);
    this.sessionContexts.delete(id);
    this.terminatePty(pty, immediate);
    this.options.onMemberExited?.(member.runId, id, -1);
    return next;
  }

  forget(id: string) {
    this.flushPtyBatch(id);
    if (this.isRunning(id)) this.kill(id, true);
    this.initialPrompts.delete(id);
    this.sessionContexts.delete(id);
    this.buffers.delete(id);
    this.memberRunIds.delete(id);
    this.configs.delete(id);
    this.workDirs.delete(id);
  }

  killAll() {
    for (const id of [...this.handles.keys()]) this.kill(id, true);
  }
}
