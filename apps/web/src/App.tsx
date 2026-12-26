import { lazy, Suspense, useEffect, useState } from "react";
import type { AgentProfile, ProbeReport, Team } from "@swarm-it/protocol";
import { createApiClient, resolveDaemonBaseUrl, resolveWsUrl, waitForDaemonReady, type SwarmApiClient } from "./lib/api";
import { SwarmWsClient, type ConnectionStatus } from "./lib/ws";
import { upsert, useTeam } from "./lib/useTeam";
import { Icon, errorText } from "./components/Controls";
import { TeamDagTab } from "./components/TeamDagTab";
import { ProfilesTab } from "./components/ProfilesTab";
import { WorktreeTab } from "./components/WorktreeTab";
import { MailboxTraceTab } from "./components/MailboxTraceTab";

const PtyGridTab = lazy(() => import("./components/PtyGridTab"));
const tabs = [
  ["dag", "Team & Task DAG"], ["terminal", "PTY Terminals"], ["profiles", "Profiles & Calibration"],
  ["branch", "Worktree Diff & Merge"], ["mail", "Mailbox & Webhooks"],
] as const;

type Tab = typeof tabs[number][0];
type Session = { api: SwarmApiClient; ws: SwarmWsClient };

function calibrated(profile: AgentProfile, report: ProbeReport): AgentProfile {
  return { ...profile, probeDetails: report, probeStatus: report.status, lastProbedAt: report.probedAt };
}

export default function App() {
  const [tab, setTab] = useState<Tab>("dag");
  const [status, setStatus] = useState<ConnectionStatus>("Connecting...");
  const [session, setSession] = useState<Session>();
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [activeId, setActiveId] = useState("");
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const active = teams.find(t => t.id === activeId) ?? teams[0];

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
          const [profiles, teams] = await Promise.all([api.listProfiles(), api.listTeams()]);
          if (signal.aborted) return;
          setProfiles(profiles);
          setTeams(teams);
          setSession({ api, ws: client });
          setRevision(n => n + 1);
          setError("");
        },
        onStatus: value => { if (!signal.aborted) setStatus(value); },
        onError: err => setError(errorText(err)),
        onEvent: event => {
          if (event.type === "team.updated") setTeams(items => upsert(items, event.team));
          if (event.type === "probe.updated") setProfiles(items => upsert(items, calibrated(event.profile, event.report)));
        },
      });
      ws = client;
      void client.connect();
    });
    return () => { controller.abort(); ws?.disconnect(); };
  }, []);

  return <>
    <header className="border-b border-zinc-800 bg-[#101013]">
      <div className="shell flex flex-wrap items-center gap-4 py-5">
        <div className="flex items-center gap-2.5">
          <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden fill="currentColor" className="text-teal-300">
            <path d="m16 1 12 7-12 7L4 8zM3 11l11.5 7v13L3 24zM29 11l-11.5 7v13L29 24z" />
          </svg>
          <h1 className="text-xl font-bold tracking-tight">swarm-it</h1>
          <span className="hidden border-l border-zinc-700 pl-3 text-sm text-zinc-400 sm:block">Control Plane</span>
        </div>
        <div className="row ml-auto">
          <span className="row mr-2 text-xs text-zinc-300" title={session?.api.baseUrl || window.location.origin}>
            <i className={`light ${status === "Connected" ? "text-teal-300" : status === "Disconnected" ? "text-rose-400" : "text-amber-300"}`} />
            {status}
          </span>
          <select aria-label="Active team" className="max-w-56" disabled={!teams.length} value={active?.id ?? ""} onChange={e => setActiveId(e.target.value)}>
            {!teams.length && <option value="">No teams</option>}
            {teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </div>
      </div>
      <nav className="shell flex gap-6 overflow-x-auto" aria-label="Control plane">
        {tabs.map(([key, title]) => <button key={key} aria-current={tab === key ? "page" : undefined} onClick={() => setTab(key)}>
          <Icon name={key} />{title}
        </button>)}
      </nav>
    </header>
    <main className="shell space-y-5 py-7">
      {error && <div role="alert" className="warning">{error} · Retrying connection…</div>}
      {session ? <Workspace key={active?.id} {...session} selected={active} profiles={profiles} tab={tab} revision={revision}
        onTeam={team => { setTeams(list => upsert(list, team)); setActiveId(team.id); }}
        onProfile={profile => setProfiles(list => upsert(list, profile))}
        onProbe={report => setProfiles(list => list.map(p => p.id === report.profileId ? calibrated(p, report) : p))}
        onDelete={id => setProfiles(list => list.filter(p => p.id !== id))}
      /> : <div className="panel empty" role="status">Waiting for the swarm-it daemon…</div>}
    </main>
  </>;
}

function Workspace({ api, ws, selected, profiles, tab, revision, onTeam, onProfile, onProbe, onDelete }: Session & {
  selected?: Team; profiles: AgentProfile[]; tab: Tab; revision: number;
  onTeam: (team: Team) => void; onProfile: (profile: AgentProfile) => void; onDelete: (id: string) => void;
  onProbe: (report: ProbeReport) => void;
}) {
  const data = useTeam(api, ws, selected, revision);
  if (tab === "profiles") return <ProfilesTab {...{ api, profiles, onProfile, onProbe, onDelete }} />;
  if (!selected && tab !== "dag") return <div className="panel empty">Create a team in Team &amp; Task DAG to get started.</div>;
  return <>
    {data.errors.length > 0 && <div role="alert" className="warning row">{data.errors.join(" · ")} <button onClick={data.refresh}>Retry</button></div>}
    {tab === "dag" && <TeamDagTab {...{ api, profiles, data, onTeam }} />}
    {tab === "terminal" && <Suspense fallback="Loading terminals…"><PtyGridTab {...{ api, ws, profiles, data }} /></Suspense>}
    {tab === "branch" && <WorktreeTab api={api} data={data} />}
    {tab === "mail" && <MailboxTraceTab api={api} data={data} />}
  </>;
}
