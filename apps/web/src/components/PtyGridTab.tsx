import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { RunMember } from "@swarm-it/protocol";
import type { SwarmApiClient } from "../lib/api";
import type { SwarmWsClient } from "../lib/ws";
import type { RunData } from "../lib/useRuns";
import { MemberActions } from "./Controls";
import { StatusBadge } from "./StatusBadge";

type PaneProps = {
  api: SwarmApiClient;
  ws: SwarmWsClient;
  member: RunMember;
  cachedOutput?: string;
  onMember: (member: RunMember) => void;
};

export function PtyPane({ ws, api, member, onMember, cachedOutput }: PaneProps) {
  const host = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const cachedOutputRef = useRef(cachedOutput);
  const hasWrittenRef = useRef(false);
  const { id, runId } = member;

  useEffect(() => {
    cachedOutputRef.current = cachedOutput;
  }, [cachedOutput]);

  useEffect(() => {
    const element = host.current!;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      fontFamily: "JetBrains Mono, Menlo, Consolas, monospace",
      theme: { background: "#191816", foreground: "#F3F1E9", cursor: "#C6613F" },
    });
    const fit = new FitAddon();
    terminalRef.current = term;
    hasWrittenRef.current = false;
    term.loadAddon(fit);
    term.open(element);
    if (cachedOutputRef.current) {
      term.write(cachedOutputRef.current);
      hasWrittenRef.current = true;
    }
    const input = term.onData(data => ws.send({ type: "pty.input", memberId: id, data }));
    const stop = ws.listen(event => {
      if (event.type !== "member.pty_data" && event.type !== "member.pty_snapshot") return;
      if (event.runId !== runId || event.memberId !== id) return;
      if (event.type === "member.pty_snapshot") {
        term.reset();
        if (event.output) term.write(event.output);
        hasWrittenRef.current = true;
      } else if (event.chunk) {
        term.write(event.chunk);
        hasWrittenRef.current = true;
      }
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
      terminalRef.current = null;
      term.dispose();
    };
  }, [ws, id, runId]);

  useEffect(() => {
    if (!cachedOutput || hasWrittenRef.current || !terminalRef.current) return;
    terminalRef.current.write(cachedOutput);
    hasWrittenRef.current = true;
  }, [cachedOutput]);

  return (
    <article className="panel min-w-0 space-y-3">
      <div className="bar">
        <div className="row">
          <h3>{member.name}</h3>
          <StatusBadge value={member.role} />
          <StatusBadge value={member.status} />
          <span className="tag">{member.cliType}</span>
          {member.pid != null && <span className="tag">PID {member.pid}</span>}
        </div>
      </div>
      {member.currentWork && (
        <div className="truncate text-xs text-[#4A4740]">
          <span className="text-[#7C786F]">Focus: </span>
          {member.currentWork}
          {member.currentTool ? ` (${member.currentTool})` : ""}
        </div>
      )}
      <div className="rounded-xl border border-[#3D3C38] bg-[#191816] p-2.5">
        <div ref={host} className="h-80 overflow-hidden" />
      </div>
      <MemberActions api={api} member={member} onMember={onMember} />
    </article>
  );
}

export default function PtyGridTab({
  ws,
  api,
  data: { members, memberOutputs, onMemberUpdated },
}: {
  ws: SwarmWsClient;
  api: SwarmApiClient;
  data: RunData;
}) {
  const [hidden, setHidden] = useState<string[]>([]);
  const [grid, setGrid] = useState(true);
  const ptyMembers = members.filter(m => m.pid != null || Boolean(memberOutputs[m.id]));
  const visible = ptyMembers.filter(member => !hidden.includes(member.id));

  return (
    <div className="space-y-4">
      <div className="bar">
        <div>
          <h2>Agent Session Terminals</h2>
          <p className="text-xs text-[#6E6A61]">Live PTY streams with ring-buffer scrollback restoration</p>
        </div>
        <button
          type="button"
          aria-pressed={grid}
          className={grid ? "border-[#C6613F] bg-[#FBF0EC] text-xs text-[#9E4527]" : "ghost text-xs"}
          onClick={() => setGrid(!grid)}
        >
          {grid ? "Two-column grid" : "Single-column stack"}
        </button>
      </div>
      {ptyMembers.length === 0 ? (
        <p className="panel empty">
          No local PTY terminals attached to this session. External CLI runs report telemetry via webhooks.
        </p>
      ) : (
        <>
          <div className="row">
            {ptyMembers.map(m => (
              <label key={m.id} className="tag cursor-pointer">
                <input
                  type="checkbox"
                  checked={!hidden.includes(m.id)}
                  onChange={e =>
                    setHidden(e.target.checked ? hidden.filter(id => id !== m.id) : [...hidden, m.id])
                  }
                />
                {m.name}
              </label>
            ))}
          </div>
          <div className={`grid grid-cols-1 gap-4 ${grid && visible.length > 1 ? "md:grid-cols-2" : ""}`}>
            {visible.map(member => (
              <PtyPane
                key={member.id}
                ws={ws}
                api={api}
                member={member}
                onMember={onMemberUpdated}
                cachedOutput={memberOutputs[member.id]}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
