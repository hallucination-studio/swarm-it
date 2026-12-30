import type { FrontierNode, RunMember } from "@swarm-it/protocol";
import { cleanTerminalPreviewLines, stripInlineMarkdown } from "../lib/sanitize";
import { formatTokens, Icon } from "./Controls";
import { StatusBadge } from "./StatusBadge";

type RosterRow = {
  member: RunMember;
  depth: number;
  parentName?: string;
};

const roleAccent: Record<string, string> = {
  EXPLORER: "border-l-[#8B5CF6]",
  JUDGE: "border-l-[#3D3C38]",
  ARCHITECT: "border-l-[#2E5A88]",
  BUILDER: "border-l-[#C6613F]",
  INTEGRATOR: "border-l-[#2D6A4F]",
  LEAD: "border-l-[#3D3C38]",
  WORKER: "border-l-[#C6613F]",
  SCOUT: "border-l-[#6B705C]",
  REVIEWER: "border-l-[#8C5E3C]",
};

const cliBadgeClass: Record<RunMember["cliType"], string> = {
  codex: "border-[#C6613F]/35 bg-[#FBF0EC] text-[#8B3E22]",
  agy: "border-[#2E5A88]/35 bg-[#EEF4FA] text-[#1F4368]",
  dsh: "border-[#6D4C9E]/35 bg-[#F4EFFA] text-[#4E3475]",
  pi: "border-[#2D6A4F]/35 bg-[#EDF6F1] text-[#1F513A]",
  generic: "border-[#DFDBD0] bg-[#EFECE3] text-[#4A4740]",
};

export function buildMemberHierarchy(members: RunMember[]): RosterRow[] {
  const byId = new Map(members.map(m => [m.id, m]));
  const children = new Map<string, RunMember[]>();
  const roots: RunMember[] = [];

  for (const member of members) {
    if (member.parentMemberId && member.parentMemberId !== member.id && byId.has(member.parentMemberId)) {
      const list = children.get(member.parentMemberId) ?? [];
      list.push(member);
      children.set(member.parentMemberId, list);
    } else {
      roots.push(member);
    }
  }

  const ordered: RosterRow[] = [];
  const visited = new Set<string>();

  function visit(member: RunMember, depth: number, parentName?: string) {
    if (visited.has(member.id)) return;
    visited.add(member.id);
    ordered.push({ member, depth, parentName });
    for (const child of children.get(member.id) ?? []) {
      visit(child, Math.min(depth + 1, 4), member.name);
    }
  }

  for (const root of roots) visit(root, 0);
  for (const member of members) {
    if (!visited.has(member.id)) visit(member, 0);
  }
  return ordered;
}

export function MemberRoster({
  members,
  nodes = [],
  runTotalTokens,
  memberOutputs,
  selectedNodeId,
  onOpenTerminal,
  onOpenBranch,
}: {
  members: RunMember[];
  nodes?: FrontierNode[];
  runTotalTokens: number;
  memberOutputs: Record<string, string>;
  selectedNodeId?: string | null;
  onOpenTerminal?: () => void;
  onOpenBranch?: () => void;
}) {
  const filtered = selectedNodeId
    ? members.filter(m => m.nodeId === selectedNodeId)
    : members;
  const rows = buildMemberHierarchy(filtered);
  const nodeMap = new Map(nodes.map(n => [n.id, n]));

  return (
    <section className="panel self-start space-y-3.5">
      <div className="bar">
        <h3>
          <Icon name="users" />
          Stateless Pulses
          <span className="count">{filtered.length}</span>
        </h3>
        <span className="text-[11px] text-[#7C786F]">
          {selectedNodeId ? "Filtered by selected node" : "Isolated ephemeral CLI runs"}
        </span>
      </div>

      {rows.length === 0 ? (
        <p className="empty py-6">
          No CLI pulses active yet. Waiting for Frontier Scheduler or webhook telemetry…
        </p>
      ) : (
        <div className="space-y-2.5">
          {rows.map(({ member, depth, parentName }) => {
            const sharePct = runTotalTokens > 0
              ? Math.min(100, Math.round((member.tokenUsage.totalTokens / runTotalTokens) * 100))
              : 0;
            const tail = cleanTerminalPreviewLines(memberOutputs[member.id], 2);
            const cacheTotal = member.tokenUsage.cacheReadTokens + member.tokenUsage.cacheWriteTokens;
            const hasPty = member.pid != null || Boolean(memberOutputs[member.id]);
            const boundNode = member.nodeId ? nodeMap.get(member.nodeId) : undefined;

            return (
              <article
                key={member.id}
                style={depth > 0 ? { marginLeft: `${depth * 1}rem` } : undefined}
                className={`rounded-xl border border-l-4 border-[#E2DDD0] bg-[#FFFFFF] p-3.5 transition-all ${
                  roleAccent[member.role] ?? "border-l-[#3D3C38]"
                }`}
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="row min-w-0 flex-1">
                      <strong className="text-[13.5px] text-[#141413]">{member.name}</strong>
                      <StatusBadge value={member.role} />
                      <StatusBadge value={member.status} />
                    </div>
                    <div className="row shrink-0">
                      {member.worktreePath && onOpenBranch && (
                        <button
                          type="button"
                          className="ghost px-2 py-0.5 text-[11px]"
                          onClick={onOpenBranch}
                        >
                          View Diff
                        </button>
                      )}
                      {hasPty && onOpenTerminal && (
                        <button
                          type="button"
                          className="ghost px-2 py-0.5 text-[11px]"
                          onClick={onOpenTerminal}
                        >
                          Terminal
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="row text-[11px]">
                    <span className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-medium ${cliBadgeClass[member.cliType]}`}>
                      {member.cliType}
                      {member.model ? ` · ${member.model}` : ""}
                      {member.effort ? ` (${member.effort})` : ""}
                    </span>
                    {member.hedgedFromMemberId && <span className="tag">Hedged Shadow</span>}
                    {member.pulseKind && <span className="tag">{member.pulseKind}</span>}
                    {member.lens && <span className="tag">{member.lens}</span>}
                    {boundNode && <span className="tag">Node: {boundNode.title}</span>}
                    {member.branchName && (
                      <span className="tag" title={member.worktreePath ?? undefined}>
                        ⎇ {member.branchName}
                      </span>
                    )}
                    {parentName && <span className="tag">Subagent of {parentName}</span>}
                  </div>

                  {member.circuitBreakReason && (
                    <div className="rounded-lg border border-[#B83B2A]/35 bg-[#FDF1EF] px-2.5 py-1.5 font-mono text-[11px] text-[#9E2E1F]">
                      Circuit Broken: {member.circuitBreakReason}
                    </div>
                  )}

                  <div className="text-xs leading-relaxed text-[#2C2B28]">
                    <span className="mr-1.5 text-[#7C786F]">Focus:</span>
                    <span className="font-medium text-[#141413]">
                      {member.currentWork ? stripInlineMarkdown(member.currentWork) : "Standing by"}
                    </span>
                    {member.currentTool && (
                      <span className="badge ml-1.5 border-[#C6613F]/30 bg-[#FBF0EC] text-[#9E4527]">
                        Tool: {member.currentTool}
                      </span>
                    )}
                  </div>

                  {tail.length > 0 && member.status !== "COMPLETED" && (
                    <pre className="max-h-14 overflow-hidden text-ellipsis rounded-lg border border-[#E2DDD0] bg-[#F5F3EC] px-2.5 py-1.5 font-mono text-[11px] leading-4 text-[#4A4740]">
                      {tail.join("\n")}
                    </pre>
                  )}

                  <div className="space-y-1 border-t border-[#ECE8DC] pt-2">
                    <div className="bar text-[11px]">
                      <span className="text-[#6E6A61]">
                        Turns <strong className="text-[#191816]">{member.turnCount}</strong>
                        {" · "}Tools{" "}
                        <strong className="text-[#191816]">
                          {member.toolCallCount}
                          {boundNode ? `/${boundNode.contract.maxToolCalls}` : ""}
                        </strong>
                        {member.errorCount > 0 && (
                          <span className="text-[#9E2E1F]"> · Errors {member.errorCount}</span>
                        )}
                      </span>
                      <span className="font-mono font-semibold text-[#141413]">
                        {formatTokens(member.tokenUsage.totalTokens)} ({sharePct}%)
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#EAE6DC]">
                      <div
                        className="h-full transition-all"
                        style={{ width: `${sharePct}%`, backgroundColor: "#C6613F" }}
                      />
                    </div>
                    <div className="flex justify-between font-mono text-[10px] text-[#7C786F]">
                      <span>in {formatTokens(member.tokenUsage.inputTokens)}</span>
                      <span>out {formatTokens(member.tokenUsage.outputTokens)}</span>
                      <span>cache {formatTokens(cacheTotal)}</span>
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
