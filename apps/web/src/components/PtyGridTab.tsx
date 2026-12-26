import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { AgentProfile, TeamMember } from "@swarm-it/protocol";
import type { SwarmWsClient } from "../lib/ws";
import type { TeamData } from "../lib/useTeam";
import { MemberActions, type MemberControls } from "./Controls";
import { StatusBadge } from "./StatusBadge";

type PaneProps = MemberControls & { ws: SwarmWsClient; member: TeamMember; profile?: AgentProfile };

export function PtyPane({ ws, api, member, profile, onMember }: PaneProps) {
  const host = useRef<HTMLDivElement>(null);
  const { id, teamId } = member;
  useEffect(() => {
    const element = host.current!;
    const term = new Terminal({
      cursorBlink: true, fontSize: 13, fontFamily: "Menlo, Consolas, monospace",
      theme: { background: "#09090b", foreground: "#e4e4e7", cursor: "#5eead4" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    const input = term.onData(data => ws.send({ type: "pty.input", memberId: id, data }));
    const stop = ws.listen(event => {
      if (event.type === "member.pty_data" && event.teamId === teamId && event.memberId === id) term.write(event.chunk);
    });
    function resize() {
      fit.fit();
      if (term.cols && term.rows) ws.send({ type: "pty.resize", memberId: id, cols: term.cols, rows: term.rows });
    }
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : undefined;
    const stopResize = ws.onOpen(resize);
    observer?.observe(element);
    window.addEventListener("resize", resize);
    resize();
    return () => {
      stop();
      stopResize();
      observer?.disconnect();
      window.removeEventListener("resize", resize);
      input.dispose();
      term.dispose();
    };
  }, [ws, id, teamId]);
  return <article className="panel min-w-0 space-y-3">
    <h3>{member.name} {profile && <StatusBadge value={profile.tier} />}<StatusBadge value={member.lifecycleState} /></h3>
    <div className="rounded-lg bg-zinc-950 p-2"><div ref={host} className="h-80 overflow-hidden" /></div>
    <MemberActions {...{ api, member, onMember }} terminal />
  </article>;
}

export default function PtyGridTab({ ws, api, profiles, data: { members, onMember } }: Pick<PaneProps, "ws" | "api"> & {
  profiles: AgentProfile[]; data: TeamData;
}) {
  const [hidden, setHidden] = useState<string[]>([]);
  const [grid, setGrid] = useState(true);
  const visible = members.filter(member => !hidden.includes(member.id));
  return <>
    <div className="bar"><h2>PTY Terminals</h2>
      <button aria-pressed={grid} onClick={() => setGrid(!grid)}>{grid ? "Single column" : "Two columns"}</button>
    </div>
    {!members.length && <p className="panel empty">Add a member to open a terminal.</p>}
    <div className="row">
      {members.map(m => <label key={m.id} className="tag">
        <input type="checkbox" checked={!hidden.includes(m.id)} onChange={e =>
          setHidden(e.target.checked ? hidden.filter(id => id !== m.id) : [...hidden, m.id])} />
        {m.name}
      </label>)}
    </div>
    <div className={`grid grid-cols-1 gap-4 ${grid && visible.length > 1 ? "md:grid-cols-2" : ""}`}>
      {visible.map(member =>
        <PtyPane key={member.id} {...{ ws, api, member, onMember }} profile={profiles.find(p => p.id === member.profileId)} />)}
    </div>
  </>;
}
