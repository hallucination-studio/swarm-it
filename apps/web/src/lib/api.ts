import type {
  AdjudicateNodeRequest,
  AdjudicateNodeResponse,
  ApplyRunResultResponse,
  CreateFalsificationRequest,
  CreateRunRequest,
  CreateRunResponse,
  EscalateNodeRequest,
  EscalateNodeResponse,
  FalsificationEntry,
  HealthResponse,
  MemberInputRequest,
  MemberOutputResponse,
  RunDetailResponse,
  RunMember,
  TeamRun,
  WorktreeDiff,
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

const runPath = (id: string) => "/runs/" + encodeURIComponent(id);
const nodePath = (runId: string, nodeId: string) =>
  runPath(runId) + "/nodes/" + encodeURIComponent(nodeId);
const memberPath = (id: string) => "/members/" + encodeURIComponent(id);

export class SwarmApiClient {
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = normalize(baseUrl);
  }

  private async request<T>(
    path: string,
    {
      key,
      method = "GET",
      body,
      signal,
      expectVoid = false,
    }: { key?: string; method?: string; body?: unknown; signal?: AbortSignal; expectVoid?: boolean } = {},
  ): Promise<T> {
    const response = await fetch(this.baseUrl + "/api" + path, {
      method,
      signal,
      ...(body === undefined ? {} : {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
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
    if (expectVoid) return undefined as T;
    if (response.status === 204) throw new ApiError(response.status, "Empty response from " + path);
    const payload = await response.json();
    const data = payload?.data ?? payload;
    if (data == null) throw new ApiError(response.status, "Empty response from " + path);
    if (key && typeof data === "object" && !Array.isArray(data) && key in data) {
      return (data as Record<string, unknown>)[key] as T;
    }
    return data as T;
  }

  getHealth(signal?: AbortSignal) {
    return this.request<HealthResponse>("/health", { key: "health", signal });
  }

  listRuns(signal?: AbortSignal) {
    return this.request<TeamRun[]>("/runs", { key: "runs", signal });
  }

  createRun(body: CreateRunRequest) {
    return this.request<CreateRunResponse>("/runs", { method: "POST", body });
  }

  getRunDetail(id: string, signal?: AbortSignal) {
    return this.request<RunDetailResponse>(runPath(id), { signal });
  }

  adjudicateNode(runId: string, nodeId: string, body: AdjudicateNodeRequest) {
    return this.request<AdjudicateNodeResponse>(nodePath(runId, nodeId) + "/adjudicate", {
      method: "POST",
      body,
    });
  }

  escalateNode(runId: string, nodeId: string, body: EscalateNodeRequest) {
    return this.request<EscalateNodeResponse>(nodePath(runId, nodeId) + "/escalate", {
      method: "POST",
      body,
    });
  }

  addFalsification(runId: string, body: CreateFalsificationRequest) {
    return this.request<FalsificationEntry>(runPath(runId) + "/ledger", {
      method: "POST",
      body,
    });
  }

  getRunDiff(runId: string) {
    return this.request<WorktreeDiff>(runPath(runId) + "/diff", { key: "diff" });
  }

  applyVerifiedResult(runId: string) {
    return this.request<ApplyRunResultResponse>(runPath(runId) + "/apply", { method: "POST" });
  }

  cancelRun(id: string) {
    return this.request<TeamRun>(runPath(id) + "/cancel", { key: "run", method: "POST" });
  }

  deleteRun(id: string) {
    return this.request<void>(runPath(id), { method: "DELETE", expectVoid: true });
  }

  getMemberOutput(id: string) {
    return this.request<MemberOutputResponse>(memberPath(id) + "/output", { key: "memberOutput" });
  }

  sendMemberInput(id: string, body: MemberInputRequest) {
    return this.request<void>(memberPath(id) + "/input", { method: "POST", body, expectVoid: true });
  }

  killMember(id: string) {
    return this.request<RunMember>(memberPath(id) + "/kill", { key: "member", method: "POST" });
  }

  getWorktreeDiff(id: string) {
    return this.request<WorktreeDiff>(memberPath(id) + "/diff", { key: "diff" });
  }
}

export const createApiClient = (baseUrl: string) => new SwarmApiClient(baseUrl);
