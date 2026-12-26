import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawn, type IPty } from "node-pty";
import type { AgentProfile, LifecycleState, TeamMember } from "@swarm-it/protocol";
import { getCodexHomeDir, type AdapterOptions, type AdapterRegistry } from "../adapters/index.js";
import { shimFile } from "../adapters/types.js";
import type { SwarmDatabase } from "../db/index.js";
import { OutputRingBuffer } from "./ring-buffer.js";

export function ensureNodePtySpawnHelperExecutable() {
  const root = dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
  const helper = join(root, "prebuilds", process.platform + "-" + process.arch, "spawn-helper");
  if (existsSync(helper) && (statSync(helper).mode & 0o111) === 0) chmodSync(helper, 0o755);
}

export function buildMemberEnv(
  profile: AgentProfile, memberId: string, token: string, url: string, cwd: string, options?: AdapterOptions,
): NodeJS.ProcessEnv {
  const env = { ...process.env, ...profile.env };
  if (profile.cliType === "codex" && profile.env.CODEX_HOME === undefined) {
    env.CODEX_HOME = getCodexHomeDir(cwd);
  }
  const bins = new Set<string>();
  if (dirname(profile.binaryPath) !== ".") bins.add(dirname(resolve(cwd, profile.binaryPath)));
  for (let dir of [import.meta.dirname, resolve(cwd)]) {
    while (dir !== dirname(dir)) {
      const bin = join(dir, "node_modules", ".bin");
      if (existsSync(bin)) bins.add(bin);
      dir = dirname(dir);
    }
  }
  bins.add(dirname(resolve(options?.shimCliPath ?? shimFile("dist/cli.js"))));
  const base = url.replace(/\/+$/, "");
  return {
    ...env, PATH: [...bins, env.PATH].filter(Boolean).join(delimiter),
    SWARM_WEBHOOK_URL: base + "/api/webhooks/lifecycle/" + memberId,
    SWARM_DAEMON_URL: base, SWARM_MEMBER_ID: memberId, SWARM_TOKEN: token, SWARM_CLI_TYPE: profile.cliType,
  };
}

export interface PtySupervisorOptions {
  db: SwarmDatabase;
  adapters: AdapterRegistry;
  getDaemonUrl: () => string;
  getMemberToken: (memberId: string) => string | undefined;
  onPtyData?: (teamId: string, memberId: string, chunk: string) => void;
  onStateChanged?: (member: TeamMember, previousState: LifecycleState) => void;
  adapterOptions?: AdapterOptions;
  ptySpawn?: typeof spawn;
}

export class PtyConflictError extends Error {}

export class PtySupervisor {
  private readonly handles = new Map<string, IPty>();
  private readonly buffers = new Map<string, OutputRingBuffer>();

  constructor(private readonly options: PtySupervisorOptions) {}

  isRunning(id: string) { return this.handles.has(id); }

  getBuffer(id: string) {
    let buffer = this.buffers.get(id);
    if (!buffer) this.buffers.set(id, buffer = new OutputRingBuffer());
    return buffer;
  }

  private member(id: string) {
    const member = this.options.db.getMember(id);
    if (!member) throw new Error("Unknown member: " + id);
    return member;
  }

  private update(member: TeamMember, patch: Partial<TeamMember>) {
    const next = this.options.db.updateMember(member.id, patch);
    if (member.lifecycleState !== next.lifecycleState) this.options.onStateChanged?.(next, member.lifecycleState);
    return next;
  }

  startMember(id: string) {
    if (this.isRunning(id)) throw new PtyConflictError("Member is already running");
    return this.launch(this.member(id));
  }

  private launch(member: TeamMember, wakeMessage?: string) {
    const { db, adapters, getMemberToken, getDaemonUrl, adapterOptions, ptySpawn = spawn } = this.options;
    const { id, teamId } = member;
    const profile = db.getProfile(member.profileId);
    const team = db.getTeam(teamId);
    const token = getMemberToken(id);
    if (!team || !profile || !token) throw new Error("Missing team, profile or webhook token");
    const cwd = member.worktreePath ?? team.repoPath;
    const mounted = { ...member, worktreePath: cwd };
    const adapter = adapters.get(profile.cliType);
    adapter.injectHooks(cwd, adapterOptions);
    const env = buildMemberEnv(profile, id, token, getDaemonUrl(), cwd, adapterOptions);
    const wake = wakeMessage === undefined ? undefined : adapter.buildWakeupCommand(mounted, wakeMessage, adapterOptions);
    const spec = wake ? { ...wake, cwd, env } : adapter.buildSpawnSpec(profile, mounted, env, adapterOptions);
    ensureNodePtySpawnHelperExecutable();
    const pty = ptySpawn(spec.command, spec.args, {
      cwd: spec.cwd, env: { ...env, ...spec.env }, name: "xterm-256color", cols: 120, rows: 36,
    });
    this.handles.set(id, pty);
    pty.onData(chunk => {
      if (this.handles.get(id) !== pty) return;
      this.getBuffer(id).append(chunk);
      this.options.onPtyData?.(teamId, id, chunk);
    });
    pty.onExit(({ exitCode, signal }) => {
      if (this.handles.get(id) !== pty) return;
      this.handles.delete(id);
      const latest = db.getMember(id);
      if (!latest) return;
      const expected = ["IDLE", "TERMINATED", "ESCALATED"].includes(latest.lifecycleState);
      this.update(latest, expected ? { pid: null } : {
        pid: null, lifecycleState: "CRASHED",
        lastError: "PTY exited with code " + exitCode + (signal ? " (signal " + signal + ")" : ""),
      });
    });
    const restarting = ["CRASHED", "TERMINATED"].includes(member.lifecycleState);
    const next = this.update(member, {
      pid: pty.pid, lifecycleState: wake ? "WORKING" : restarting ? "SPAWNING" : member.lifecycleState,
    });
    if (wake?.stdinPayload) pty.write(wake.stdinPayload);
    return next;
  }

  private active(id: string) {
    const pty = this.handles.get(id);
    if (!pty) throw new PtyConflictError("Member has no active terminal");
    return pty;
  }

  write(id: string, data: string) { this.active(id).write(data); }
  resize(id: string, cols: number, rows: number) { this.active(id).resize(cols, rows); }

  wakeMember(id: string, message: string) {
    const member = this.member(id);
    if (["TERMINATED", "CRASHED", "ESCALATED"].includes(member.lifecycleState)) {
      throw new PtyConflictError("Cannot wake a member in state " + member.lifecycleState);
    }
    if (!this.isRunning(id)) {
      if (!member.nativeSessionId) throw new PtyConflictError("Member has no session to resume");
      return this.launch(member, message);
    }
    this.write(id, message + "\r");
    return this.update(member, { lifecycleState: "WORKING" });
  }

  kill(id: string) {
    const pty = this.handles.get(id);
    const next = this.update(this.member(id), { pid: null, lifecycleState: "TERMINATED" });
    this.handles.delete(id);
    pty?.kill();
    return next;
  }

  forget(id: string) {
    if (this.isRunning(id)) this.kill(id);
    this.buffers.delete(id);
  }

  killAll() {
    for (const id of this.handles.keys()) this.kill(id);
  }
}
