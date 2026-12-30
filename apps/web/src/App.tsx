import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { CreateRunRequest, TeamRun } from "@swarm-it/protocol";
import {
  createApiClient,
  resolveDaemonBaseUrl,
  resolveWsUrl,
  waitForDaemonReady,
  type SwarmApiClient,
} from "./lib/api";
import { SwarmWsClient, type ConnectionStatus } from "./lib/ws";
import {
  isActiveRunStatus,
  shouldAutoSelectNewRun,
  upsertFront,
  useRunDetail,
} from "./lib/useRuns";
import { errorText, formatCompactTokens, Icon } from "./components/Controls";
import { RequirementComposer } from "./components/RequirementComposer";
import { EmptyState } from "./components/EmptyState";
import { RunDashboard } from "./components/RunDashboard";
import { ActivityFeedTab } from "./components/ActivityFeedTab";
import { WorktreeTab } from "./components/WorktreeTab";

const PtyGridTab = lazy(() => import("./components/PtyGridTab"));

const tabs = [
  ["overview", "Overview"],
  ["activity", "Activity Stream"],
  ["terminal", "Terminals"],
  ["branch", "Diffs"],
] as const;

type Tab = typeof tabs[number][0];
type Session = { api: SwarmApiClient; ws: SwarmWsClient };

const statusFilters = ["All", "Active", "Completed", "Failed"] as const;
type StatusFilter = typeof statusFilters[number];

const modeLabels: Record<TeamRun["mode"], string> = {
  EXPLORE_OR: "OR",
  FISSION_AND: "AND",
  DIRECT_LEAF: "LEAF",
};

function relativeAge(createdAt: string, now: number) {
  const minutes = Math.floor((now - Date.parse(createdAt)) / 60_000);
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d ago`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ago`;
  if (minutes >= 1) return `${minutes}m ago`;
  return "just now";
}

const statusDotColor: Record<TeamRun["status"], string> = {
  RUNNING: "bg-[#C6613F] animate-pulse",
  AWAITING_HUMAN: "bg-[#8B5CF6] animate-pulse",
  QUEUED: "bg-[#D9A66C]",
  COMPLETED: "bg-[#2D6A4F]",
  FAILED: "bg-[#B83B2A]",
  CANCELLED: "bg-[#948F84]",
};

export default function App() {
  const [tab, setTab] = useState<Tab>("overview");
  const [status, setStatus] = useState<ConnectionStatus>("Connecting...");
  const [session, setSession] = useState<Session>();
  const [runs, setRuns] = useState<TeamRun[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("All");
  const [now, setNow] = useState(Date.now);
  const [activeId, setActiveId] = useState("");
  const [pinnedRunId, setPinnedRunId] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [queuedHints, setQueuedHints] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");

  const active = runs.find(r => r.id === activeId) ?? runs[0];
  const data = useRunDetail(session?.api, session?.ws, active, revision);

  const runsRef = useRef(runs);
  const activeIdRef = useRef(activeId);
  const pinnedRunIdRef = useRef(pinnedRunId);
  const activeDetailCountsRef = useRef({ members: 0, events: 0 });

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => { runsRef.current = runs; }, [runs]);
  useEffect(() => { activeIdRef.current = active?.id ?? ""; }, [active?.id]);
  useEffect(() => { pinnedRunIdRef.current = pinnedRunId; }, [pinnedRunId]);
  useEffect(() => {
    activeDetailCountsRef.current = {
      members: data.members.length,
      events: data.events.length,
    };
  }, [data.members.length, data.events.length]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let ws: SwarmWsClient | undefined;

    resolveDaemonBaseUrl().then(base => {
      if (signal.aborted) return;
      const api = createApiClient(base);
      const client = new SwarmWsClient({
        getWsUrl: () => resolveWsUrl(base),
        waitForReady: async () => {
          await waitForDaemonReady(base, { signal });
          const listed = await api.listRuns(signal);
          if (signal.aborted) return;
          setRuns(listed);
          setSession({ api, ws: client });
          setRevision(n => n + 1);
          setError("");
        },
        onStatus: value => { if (!signal.aborted) setStatus(value); },
        onError: err => { if (!signal.aborted) setError(errorText(err)); },
        onEvent: event => {
          if (event.type === "run.created") {
            const currentSelected = runsRef.current.find(r => r.id === activeIdRef.current) ?? runsRef.current[0];
            const autoSelect = shouldAutoSelectNewRun({
              incoming: event.run,
              currentSelected,
              pinnedRunId: pinnedRunIdRef.current,
              currentMemberCount: activeDetailCountsRef.current.members,
              currentEventCount: activeDetailCountsRef.current.events,
            });
            setRuns(items => upsertFront(items, event.run));
            if (autoSelect) {
              setActiveId(event.run.id);
              setPinnedRunId(null);
            }
          } else if (event.type === "run.updated") {
            setRuns(items => items.some(r => r.id === event.run.id)
              ? items.map(r => r.id === event.run.id ? event.run : r)
              : upsertFront(items, event.run));
          }
        },
      });
      ws = client;
      client.subscribe(undefined);
      setSession({ api, ws: client });
      void client.connect();
    });

    return () => {
      controller.abort();
      ws?.disconnect();
    };
  }, []);

  async function handleCreateRun(request: CreateRunRequest) {
    const api = session?.api ?? createApiClient(await resolveDaemonBaseUrl());
    const response = await api.createRun(request);
    setRuns(items => upsertFront(items, response.run));
    setActiveId(response.run.id);
    setPinnedRunId(response.run.status === "RUNNING" ? response.run.id : null);
    if (response.launchCommand && response.run.status === "QUEUED") {
      setQueuedHints(prev => ({ ...prev, [response.run.id]: response.launchCommand! }));
    }
    setComposerOpen(false);
    setTab("overview");
    return response;
  }

  function handleSelectRun(nextId: string) {
    setActiveId(nextId);
    setComposerOpen(false);
    const chosen = runs.find(r => r.id === nextId);
    setPinnedRunId(chosen && isActiveRunStatus(chosen.status) ? chosen.id : null);
  }

  function handleRunDeleted(deletedId: string) {
    setRuns(items => {
      const next = items.filter(r => r.id !== deletedId);
      if (active?.id === deletedId) setActiveId(next[0]?.id ?? "");
      return next;
    });
    if (pinnedRunId === deletedId) setPinnedRunId(null);
  }

  const originTitle = session?.api.baseUrl || (typeof window !== "undefined" ? window.location.origin : "");
  const showComposer = !active || composerOpen;
  const query = searchQuery.trim().toLowerCase();
  const visibleRuns = runs.filter(run => {
    if (statusFilter === "Active" && !isActiveRunStatus(run.status)) return false;
    if (statusFilter === "Completed" && run.status !== "COMPLETED") return false;
    if (statusFilter === "Failed" && run.status !== "FAILED") return false;
    return !query || [run.title, run.requirement, run.id, run.repoPath ?? ""]
      .some(value => value.toLowerCase().includes(query));
  });

  return (
    <div className="min-h-screen flex flex-col">
      <header className="sticky top-0 z-20 border-b border-[#DFDBD0] bg-[#FAF9F5]/95 backdrop-blur-md">
        <div className="shell flex flex-wrap items-center gap-4 py-3.5">
          <div className="flex items-center gap-3">
            {/* Node-cluster emblem inspired by Anthropic's scaling-agents cover illustration */}
            <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden fill="none">
              <circle cx="8" cy="22" r="3.2" fill="#C6613F" />
              <circle cx="16" cy="9" r="3.2" fill="#141413" />
              <circle cx="24" cy="21" r="3.2" fill="#C6613F" />
              <path d="M10.2 19.6 14.3 11.7M17.8 11.7 22 18.6M11.2 22h9.6" stroke="#141413" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
            <h1 className="text-xl font-normal tracking-tight text-[#141413]">swarm-it</h1>
            <span className="hidden border-l border-[#D8D3C5] pl-3 text-xs text-[#6E6A61] sm:block">
              AND-OR Frontier Engine · Stateless Pulses &amp; Deterministic Oracles
            </span>
          </div>

          <div className="row ml-auto">
            {active && (
              <button
                type="button"
                className={composerOpen ? "ghost text-xs" : "primary px-3.5 py-1.5 text-xs"}
                onClick={() => setComposerOpen(v => !v)}
              >
                <Icon name="plus" />
                {composerOpen ? "Close" : "New Session"}
              </button>
            )}

            <span className="row mx-1 text-xs text-[#57544D]" title={originTitle}>
              <i
                className={`light ${
                  status === "Connected"
                    ? "text-[#2D6A4F]"
                    : status === "Disconnected"
                      ? "text-[#B83B2A]"
                      : "text-[#C6613F]"
                }`}
              />
              {status}
            </span>

            <select
              aria-label="Active run"
              className="h-8 w-52 truncate whitespace-nowrap text-xs"
              disabled={!runs.length}
              value={active?.id ?? ""}
              onChange={e => handleSelectRun(e.target.value)}
            >
              {!runs.length && <option value="">No sessions yet</option>}
              {runs.map(r => {
                const shortTitle = r.title.length > 24 ? r.title.slice(0, 24) + "…" : r.title;
                return (
                  <option key={r.id} value={r.id}>
                    {shortTitle} ({r.status})
                  </option>
                );
              })}
            </select>
          </div>
        </div>
      </header>

      <div className="shell flex-1 py-6">
        <div className={runs.length > 0 ? "grid items-start gap-6 lg:grid-cols-[16.5rem_minmax(0,1fr)]" : ""}>
          {runs.length > 0 && (
            <aside className="hidden lg:flex panel sticky top-20 max-h-[calc(100vh-6rem)] flex-col gap-3 p-3.5">
              <div className="bar px-1">
                <span className="caption">Sessions ({runs.length})</span>
              </div>
              <input
                aria-label="Filter sessions"
                placeholder="Filter sessions"
                className="h-8 w-full shrink-0 text-xs"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
              />
              <div className="flex flex-wrap gap-1">
                {statusFilters.map(filter => (
                  <button
                    key={filter}
                    type="button"
                    aria-pressed={filter === statusFilter}
                    onClick={() => setStatusFilter(filter)}
                    className={`rounded-full border px-2 py-1 text-[10px] font-medium ${
                      filter === statusFilter
                        ? "border-[#C6613F] bg-[#FBF3EF] text-[#963F24]"
                        : "border-[#DFDBD0] bg-white text-[#57544D] hover:border-[#C5BFAF]"
                    }`}
                  >
                    {filter}
                  </button>
                ))}
              </div>
              <div className="min-h-0 space-y-1.5 overflow-y-auto pr-0.5">
                {!visibleRuns.length && (
                  <p className="py-3 text-center text-xs text-[#6E6A61]">No matching sessions</p>
                )}
                {visibleRuns.map(r => {
                  const selected = r.id === active?.id;
                  const folder = r.repoPath?.split(/[\\/]/).filter(Boolean).pop();
                  return (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => handleSelectRun(r.id)}
                      className={`w-full flex-col items-stretch justify-start rounded-xl border p-3 text-left transition-all whitespace-normal ${
                        selected
                          ? "border-[#C6613F] bg-[#FBF3EF] text-[#141413]"
                          : "border-[#E6E2D6] bg-[#FFFFFF] text-[#3D3C38] hover:border-[#C5BFAF] hover:bg-[#FAF9F5]"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span className={`size-2 shrink-0 rounded-full ${statusDotColor[r.status]}`} />
                        <span className="min-w-0 flex-1 truncate text-xs font-semibold">{r.title}</span>
                      </div>
                      <div className="mt-1.5 flex items-center gap-1.5 text-[10px] text-[#57544D]">
                        {folder && (
                          <span title={r.repoPath ?? undefined} className="truncate rounded bg-[#F3F1E9] px-1.5 py-0.5">
                            {folder}
                          </span>
                        )}
                        <span className="shrink-0 font-mono font-semibold">{modeLabels[r.mode]}</span>
                        <time className="ml-auto shrink-0" dateTime={r.createdAt}>{relativeAge(r.createdAt, now)}</time>
                      </div>
                      <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-[#6E6A61]">
                        <span>{r.totalMemberCount} pulse{r.totalMemberCount === 1 ? "" : "s"} · {Math.round(r.progressPct)}%</span>
                        <span>{formatCompactTokens(r.tokenUsage.totalTokens)} tok</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </aside>
          )}

          <main className="min-w-0 space-y-5">
            {error && (
              <div role="alert" className="warning">
                {error} · Retrying daemon connection…
              </div>
            )}

            {showComposer && (
              <RequirementComposer
                compact={Boolean(active)}
                onClose={active ? () => setComposerOpen(false) : undefined}
                onSubmit={handleCreateRun}
              />
            )}

            {!active ? (
              <EmptyState />
            ) : (
              <>
                <nav
                  className="flex gap-6 overflow-x-auto border-b border-[#DFDBD0] px-1"
                  aria-label="Observability views"
                >
                  {tabs.map(([key, title]) => (
                    <button
                      key={key}
                      type="button"
                      aria-current={tab === key ? "page" : undefined}
                      onClick={() => setTab(key)}
                    >
                      <Icon name={key} />
                      {title}
                    </button>
                  ))}
                </nav>

                {data.errors.length > 0 && (
                  <div role="alert" className="warning row">
                    {data.errors.join(" · ")}
                    <button type="button" onClick={data.refresh}>Retry</button>
                  </div>
                )}

                {tab === "overview" && (
                  <RunDashboard
                    api={session?.api}
                    data={data}
                    queuedLaunchCommand={queuedHints[active.id]}
                    onRunDeleted={handleRunDeleted}
                    onOpenActivity={() => setTab("activity")}
                    onOpenTerminal={() => setTab("terminal")}
                    onOpenBranch={() => setTab("branch")}
                  />
                )}
                {tab === "activity" && <ActivityFeedTab data={data} />}
                {tab === "terminal" && session && (
                  <Suspense fallback={<div className="panel empty">Loading terminals…</div>}>
                    <PtyGridTab api={session.api} ws={session.ws} data={data} />
                  </Suspense>
                )}
                {tab === "branch" && session && (
                  <WorktreeTab api={session.api} data={data} />
                )}
              </>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
