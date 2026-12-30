import { useEffect, useState } from "react";
import type { RunInsights } from "@swarm-it/protocol";
import type { SwarmApiClient } from "../lib/api";
import { isActiveRunStatus, type RunData } from "../lib/useRuns";
import { Action, formatDuration } from "./Controls";
import { FalsificationLedgerPanel, FrontierPhysicsCards } from "./FalsificationLedgerPanel";
import { FormattedText } from "./FormattedText";
import { FrontierGraphPanel } from "./FrontierGraphPanel";
import { MemberRoster } from "./MemberRoster";
import { StatusBadge } from "./StatusBadge";

function CliCompanion({ shortId, hasBranch }: { shortId: string; hasBranch: boolean }) {
  const commands = [`swarm-it status ${shortId}`, `swarm-it diff ${shortId}`];
  if (hasBranch) commands.push(`swarm-it apply ${shortId}`);

  const [copyLabel, setCopyLabel] = useState("Copy CLI");
  useEffect(() => {
    if (copyLabel === "Copy CLI" || copyLabel === "Copying…") return;
    const timer = setTimeout(() => setCopyLabel("Copy CLI"), 2000);
    return () => clearTimeout(timer);
  }, [copyLabel]);

  async function copyCommands() {
    setCopyLabel("Copying…");
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard?.writeText) {
        setCopyLabel("Copy manually");
        return;
      }
      await clipboard.writeText(commands.join("\n"));
      setCopyLabel("Copied");
    } catch {
      setCopyLabel("Copy manually");
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-[#E2DDD0] bg-[#FAF9F5] px-3 py-2">
      <span className="caption">CLI Companion</span>
      {commands.map(command => (
        <code key={command} className="select-all break-words font-mono text-xs text-[#4A4740]">{command}</code>
      ))}
      <button
        type="button"
        className="ml-auto rounded-md border border-[#C6613F]/40 bg-white px-2.5 py-1 text-xs font-medium text-[#7D361D] hover:bg-[#FBF0EC]"
        aria-live="polite"
        disabled={copyLabel !== "Copy CLI"}
        onClick={copyCommands}
      >
        {copyLabel}
      </button>
    </div>
  );
}

export function RunDashboard({
  api,
  data,
  queuedLaunchCommand,
  onRunDeleted,
  onOpenTerminal,
  onOpenBranch,
}: {
  api?: SwarmApiClient;
  data: RunData;
  queuedLaunchCommand?: string;
  onRunDeleted: (runId: string) => void;
  onOpenActivity?: () => void;
  onOpenTerminal: () => void;
  onOpenBranch?: () => void;
}) {
  const { run, nodes, proposals, ledger, members, insights, memberOutputs, onRunUpdated, refresh } = data;
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [applyFeedback, setApplyFeedback] = useState<string>("");

  const active = run ? isActiveRunStatus(run.status) : false;

  useEffect(() => {
    setSelectedNodeId(null);
    setApplyFeedback("");
  }, [run?.id]);

  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, run?.id]);

  if (!run) return null;

  const shortId = run.id.slice(0, 8);
  const incomplete = run.status === "COMPLETED" && run.completedNodes < run.totalNodes;
  const hasBranch = Boolean(run.integrationBranch) && !incomplete && run.status !== "FAILED" && run.status !== "CANCELLED";
  const progress = Math.max(0, Math.min(100, Math.round(run.progressPct)));
  const endMs = run.completedAt ? Date.parse(run.completedAt) : nowMs;
  const elapsedMs = Math.max(0, endMs - Date.parse(run.createdAt));

  const effectiveInsights: RunInsights = insights ?? {
    runId: run.id,
    peakConcurrentMembers: run.peakConcurrentMembers,
    readyFrontierWidth: run.readyNodes,
    orNodeCount: nodes.filter(n => n.kind === "OR").length,
    andNodeCount: nodes.filter(n => n.kind === "AND").length,
    leafNodeCount: nodes.filter(n => n.kind === "LEAF").length,
    oraclePassCount: 0,
    oracleFailCount: 0,
    circuitBreakCount: run.circuitBreakCount,
    autoEscalationCount: run.autoEscalationCount,
    falsificationPrunedCount: ledger.length,
    hedgedPulseCount: run.hedgedPulseCount ?? 0,
    avgTokensPerCompletedNode: 0,
    cacheHitRatio: 0,
    outputToInputRatio: 0,
    errorRate: 0,
    setupSharePct: 0,
    recommendations: [],
  };

  const progressLabel = run.totalNodes > 0
    ? `${progress}% · ${run.completedNodes}/${run.totalNodes} frontier nodes`
    : run.status === "COMPLETED"
      ? `${progress}% · Completed`
      : `${progress}%`;

  const canApplyBranch = Boolean(
    api &&
    run.status === "COMPLETED" &&
    run.repoPath &&
    hasBranch,
  );

  return (
    <div className="space-y-5">
      {queuedLaunchCommand && run.status === "QUEUED" && (
        <div role="status" className="rounded-xl border border-[#C6613F]/35 bg-[#FBF0EC] px-4 py-2.5 text-xs text-[#7D361D]">
          Run queued for external CLI execution:
          <code className="ml-1.5 font-mono">{queuedLaunchCommand}</code>
        </div>
      )}

      {run.status === "AWAITING_HUMAN" && (
        <div role="status" className="rounded-xl border border-[#8B5CF6]/45 bg-[#F5F3FF] px-4 py-3 text-xs text-[#5B21B6]">
          <strong>Human Checkpoint Active:</strong> Review the competing OR proposals below and click{" "}
          <strong>Select Winner &amp; Freeze Contract</strong> to launch parallel AND slice construction.
        </div>
      )}

      {incomplete && (
        <div role="alert" className="warning">
          Only {run.completedNodes}/{run.totalNodes} nodes completed. Review the graph and worktree diffs before applying.
        </div>
      )}

      {/* Zone 1: Frontier Run Executive Header */}
      <section className="panel space-y-4">
        <div className="bar items-start border-b border-[#C6613F]/40 pb-3.5">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="row">
              <span className="caption text-[#C6613F]">Frontier Session</span>
              <span className="tag font-mono">#{shortId}</span>
              <StatusBadge value={run.status} />
              <span className="tag">{run.mode}</span>
              <span className="tag">{run.cliType}</span>
              {run.gateZeroDecision && (
                <span className="tag" title={run.gateZeroDecision.reason}>
                  Gate0: {run.gateZeroDecision.action}
                </span>
              )}
              {run.hedgedPulseCount > 0 && (
                <span className="tag">Hedged: {run.hedgedPulseCount}</span>
              )}
              <span className="tag">Elapsed {formatDuration(elapsedMs)}</span>
            </div>
            <h2 className="text-2xl leading-snug text-[#141413]">{run.title}</h2>
            {run.requirement.trim() !== run.title.trim() && (
              <p className="text-[13px] leading-relaxed text-[#4A4740]">{run.requirement}</p>
            )}
            <div className="flex flex-wrap gap-3 font-mono text-[11px] text-[#7C786F]">
              {run.repoPath && <span>{run.repoPath} ({run.baseBranch})</span>}
              {run.integrationBranch && <span>Branch: {run.integrationBranch}</span>}
              {run.verifyCommand && <span>Oracle: {run.verifyCommand}</span>}
            </div>
          </div>

          {api && (
            <div className="row shrink-0">
              {canApplyBranch && (
                <Action
                  className="primary text-xs"
                  onClick={async () => {
                    const res = await api.applyVerifiedResult(run.id);
                    setApplyFeedback(res.message);
                  }}
                >
                  Apply Verified Branch
                </Action>
              )}
              {active ? (
                <Action
                  className="danger text-xs"
                  onClick={async () => onRunUpdated(await api.cancelRun(run.id))}
                >
                  Cancel Run
                </Action>
              ) : (
                <Action
                  className="danger text-xs"
                  onClick={async () => {
                    await api.deleteRun(run.id);
                    onRunDeleted(run.id);
                  }}
                >
                  Delete Run
                </Action>
              )}
            </div>
          )}
        </div>

        <CliCompanion key={`${run.id}:${hasBranch}`} shortId={shortId} hasBranch={hasBranch} />

        {applyFeedback && (
          <div role="status" className="rounded-lg border border-[#2D6A4F]/30 bg-[#EDF6F1] px-3 py-2 text-xs text-[#1F513A]">
            {applyFeedback}
          </div>
        )}

        <div className="space-y-1.5">
          <div className="bar text-xs">
            <span className="caption">Overall Progress</span>
            <span className="font-mono font-semibold text-[#141413]">{progressLabel}</span>
          </div>
          <div
            role="progressbar"
            aria-label="Overall Progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
            className="h-2 w-full overflow-hidden rounded-full bg-[#E6E2D6]"
          >
            <div
              className="h-full transition-all duration-300"
              style={{
                width: `${progress}%`,
                backgroundColor:
                  run.status === "FAILED"
                    ? "#B83B2A"
                    : run.status === "COMPLETED"
                      ? "#2D6A4F"
                      : "#C6613F",
              }}
            />
          </div>
        </div>

        {run.summary && (
          <div className="rounded-xl border border-[#E2DDD0] bg-[#FFFFFF] p-3.5 text-xs leading-relaxed text-[#2C2B28]">
            <div className="caption mb-1 text-[#2D6A4F]">Run summary</div>
            <FormattedText text={run.summary} />
          </div>
        )}
      </section>

      {/* Zone 2: Frontier Physics KPIs */}
      <FrontierPhysicsCards run={run} insights={effectiveInsights} />

      {/* Zone 3: AND-OR Frontier Graph + Stateless Pulses */}
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1.4fr)_minmax(20rem,1fr)]">
        <div className="space-y-5">
          <FrontierGraphPanel
            api={api}
            runId={run.id}
            nodes={nodes}
            proposals={proposals}
            members={members}
            selectedNodeId={selectedNodeId}
            onSelectNode={setSelectedNodeId}
            onRefresh={refresh}
          />
          <FalsificationLedgerPanel ledger={ledger} />
        </div>

        <MemberRoster
          members={members}
          nodes={nodes}
          runTotalTokens={run.tokenUsage.totalTokens}
          memberOutputs={memberOutputs}
          selectedNodeId={selectedNodeId}
          onOpenTerminal={onOpenTerminal}
          onOpenBranch={onOpenBranch}
        />
      </div>
    </div>
  );
}
