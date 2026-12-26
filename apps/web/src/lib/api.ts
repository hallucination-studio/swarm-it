import { MAX_MAILBOX_HOPS, type AgentProfile, type AssignTaskRequest,
  type CreateMemberRequest, type CreateProfileRequest, type CreateTaskRequest,
  type CreateTeamRequest, type HealthResponse, type LifecycleEventRecord,
  type MailboxMessage, type MemberHandoffRequest, type MemberHandoffResponse,
  type MemberInputRequest, type MergeWorktreeRequest, type MergeWorktreeResponse,
  type ProbeReport, type ProfileScorecard, type SendMailboxMessageRequest,
  type Task, type Team, type TeamDetailResponse, type TeamMember,
  type UpdateProfileRequest, type UpdateTaskRequest, type WakeMemberRequest, type WorktreeDiff,
} from "@swarm-it/protocol";

declare global {
  interface Window {
    __SWARM_DAEMON_URL__?: string;
    __TAURI_INTERNALS__?: { invoke?: (command: string) => Promise<unknown> };
  }
}

const normalize = (url: unknown) => typeof url === "string" ? url.trim().replace(/\/+$/, "") : "";

export async function resolveDaemonBaseUrl(): Promise<string> {
  const injected = normalize(window.__SWARM_DAEMON_URL__);
  if (injected) return injected;
  try {
    const native = normalize(await window.__TAURI_INTERNALS__?.invoke?.("get_daemon_url"));
    if (native) return native;
  } catch {
    // The desktop bridge may be present before the command is available.
  }
  return normalize(import.meta.env.VITE_DAEMON_URL);
}

export function resolveWsUrl(baseUrl: string): string {
  const base = normalize(baseUrl) || window.location.origin;
  return base.replace(/^http(s?):\/\//i, "ws$1://") + "/ws";
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly body?: unknown) {
    super(message);
    this.name = "ApiError";
  }
}

function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function waitForDaemonReady(baseUrl: string, {
  maxAttempts = 12, initialDelayMs = 150, maxDelayMs = 3000, signal,
}: { maxAttempts?: number; initialDelayMs?: number; maxDelayMs?: number; signal?: AbortSignal } = {}): Promise<HealthResponse> {
  const api = createApiClient(baseUrl);
  let backoff = Math.min(initialDelayMs, maxDelayMs);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal?.throwIfAborted();
    try {
      const health = await api.getHealth(signal);
      if (health.ok === true) return health;
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt === maxAttempts) throw error;
    }
    if (attempt < maxAttempts) await delay(backoff, signal);
    backoff = Math.min(backoff * 2, maxDelayMs);
  }
  throw new Error("Daemon did not become ready");
}

const profile = (id: string) => "/profiles/" + encodeURIComponent(id);
const team = (id: string) => "/teams/" + encodeURIComponent(id);
const member = (id: string) => "/members/" + encodeURIComponent(id);
const task = (id: string) => "/tasks/" + encodeURIComponent(id);

export class SwarmApiClient {
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = normalize(baseUrl);
  }

  private async request<T>(path: string, key: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetch(this.baseUrl + "/api" + path, {
      method, signal,
      ...(body === undefined ? {} : {
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }),
    });
    if (!response.ok) {
      let payload;
      if (response.text) {
        const raw = await response.text();
        try { payload = JSON.parse(raw); } catch { payload = raw; }
      } else {
        payload = await response.json();
      }
      const message = payload?.message ?? payload?.error?.message ?? payload?.error ?? payload;
      throw new ApiError(response.status, typeof message === "string" && message || response.statusText || "Request failed", payload);
    }
    if (!key) return undefined as T;
    if (response.status === 204) throw new ApiError(response.status, "Empty response from " + path);
    const payload = await response.json();
    const data = payload?.data ?? payload;
    if (data == null) throw new ApiError(response.status, "Empty response from " + path);
    return data[key] ?? data;
  }

  getHealth(signal?: AbortSignal) { return this.request<HealthResponse>("/health", "health", "GET", undefined, signal); }

  listProfiles() { return this.request<AgentProfile[]>("/profiles", "profiles"); }
  createProfile(body: CreateProfileRequest) { return this.request<AgentProfile>("/profiles", "profile", "POST", body); }
  updateProfile(id: string, body: UpdateProfileRequest) { return this.request<AgentProfile>(profile(id), "profile", "PATCH", body); }
  deleteProfile(id: string) { return this.request<void>(profile(id), "", "DELETE"); }
  runProfileProbe(id: string) { return this.request<ProbeReport>(profile(id) + "/probe", "report", "POST"); }
  getProfileScorecard(id: string) { return this.request<ProfileScorecard>(profile(id) + "/scorecard", "scorecard"); }

  listTeams() { return this.request<Team[]>("/teams", "teams"); }
  createTeam(body: CreateTeamRequest) { return this.request<Team>("/teams", "team", "POST", body); }
  getTeamDetail(id: string) { return this.request<TeamDetailResponse>(team(id), "detail"); }
  deleteTeam(id: string) { return this.request<void>(team(id), "", "DELETE"); }

  listMembers(id: string) { return this.request<TeamMember[]>(team(id) + "/members", "members"); }
  createMember(id: string, body: CreateMemberRequest) { return this.request<TeamMember>(team(id) + "/members", "member", "POST", body); }
  startMember(id: string) { return this.request<TeamMember>(member(id) + "/start", "member", "POST"); }
  wakeMember(id: string, body: WakeMemberRequest) { return this.request<TeamMember>(member(id) + "/wake", "member", "POST", body); }
  killMember(id: string) { return this.request<TeamMember>(member(id) + "/kill", "member", "POST"); }
  sendMemberInput(id: string, body: MemberInputRequest) { return this.request<void>(member(id) + "/input", "", "POST", body); }
  handoffMember(id: string, body: MemberHandoffRequest) {
    return this.request<MemberHandoffResponse>(member(id) + "/handoff", "handoff", "POST", body);
  }

  listTasks(id: string) { return this.request<Task[]>(team(id) + "/tasks", "tasks"); }
  createTask(id: string, body: CreateTaskRequest) { return this.request<Task>(team(id) + "/tasks", "task", "POST", body); }
  updateTask(id: string, body: UpdateTaskRequest) { return this.request<Task>(task(id), "task", "PATCH", body); }
  assignTask(id: string, body: AssignTaskRequest) { return this.request<Task>(task(id) + "/assign", "task", "POST", body); }

  listMailbox(id: string) { return this.request<MailboxMessage[]>(team(id) + "/mailbox", "messages"); }
  async sendMailboxMessage(id: string, body: SendMailboxMessageRequest) {
    const hops = body.hopCount ?? 0;
    if (!Number.isInteger(hops) || hops < 0 || hops > MAX_MAILBOX_HOPS) {
      throw new ApiError(400, `Hop count must be between 0 and ${MAX_MAILBOX_HOPS}.`);
    }
    return this.request<MailboxMessage>(team(id) + "/mailbox", "message", "POST", body);
  }

  getWorktreeDiff(id: string) { return this.request<WorktreeDiff>(member(id) + "/diff", "diff"); }
  mergeWorktree(id: string, body: MergeWorktreeRequest) {
    return this.request<MergeWorktreeResponse>(member(id) + "/merge", "result", "POST", body);
  }
  cleanupWorktree(id: string) { return this.request<void>(member(id) + "/worktree", "", "DELETE"); }
  listLifecycleEvents(id: string) { return this.request<LifecycleEventRecord[]>(team(id) + "/events", "events"); }
}

export const createApiClient = (baseUrl: string) => new SwarmApiClient(baseUrl);
