import {
  CompactRunResultSchema,
  type ApplyRunResultResponse,
  type CompactRunResult,
  type RunDetailResponse,
  type TeamRun,
} from "@swarm-it/protocol";

export function formatDurationMs(run: TeamRun): number {
  const end = run.completedAt ? Date.parse(run.completedAt) : Date.now();
  return Math.max(0, end - Date.parse(run.createdAt));
}

export function formatDurationSec(run: TeamRun): string {
  const sec = formatDurationMs(run) / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  return `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`;
}

function truncateTail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (!trimmed || maxChars <= 0) return "";
  if (trimmed.length <= maxChars) return trimmed;
  return `…[truncated ${trimmed.length - maxChars} chars]\n${trimmed.slice(-maxChars)}`;
}

export interface BuildCompactRunSummaryOptions {
  daemonUrl?: string;
  applyResult?: ApplyRunResultResponse | null;
  maxFailureOutputChars?: number;
}

/**
 * Pure contract projection turning a verbose RunDetailResponse into a crisp,
 * context-efficient CompactRunResult suitable for calling coding agents.
 */
export function buildCompactRunSummary(
  detail: RunDetailResponse,
  options: BuildCompactRunSummaryOptions = {},
): CompactRunResult {
  const { run, nodes, proposals, ledger, insights } = detail;
  const maxFailureOutputChars = options.maxFailureOutputChars ?? 1200;
  const shortId = run.id.slice(0, 8);
  const rootNode = (run.rootNodeId ? nodes.find(n => n.id === run.rootNodeId) : null) ?? nodes[0] ?? null;

  const winningProposal =
    proposals.find(p => p.status === "SELECTED") ??
    (rootNode?.winningProposalId ? proposals.find(p => p.id === rootNode.winningProposalId) : null) ??
    null;

  const activeOracle = rootNode?.lastOracle ?? winningProposal?.oracleResult ?? null;
  const oracle = activeOracle
    ? {
        passed: activeOracle.passed,
        exitCode: activeOracle.exitCode,
        command: activeOracle.command ?? run.verifyCommand ?? null,
        violatedPaths: activeOracle.violatedPaths,
        durationMs: activeOracle.durationMs,
        failureTail: activeOracle.passed ? "" : truncateTail(activeOracle.output ?? "", maxFailureOutputChars),
      }
    : null;

  const changedFiles = Array.from(
    new Set(winningProposal?.changedFiles ?? []),
  ).slice(0, 60);

  const awaitingNode =
    run.status === "AWAITING_HUMAN"
      ? nodes.find(n => n.kind === "OR" && n.status === "AWAITING_ADJUDICATION") ?? nodes.find(n => n.kind === "OR") ?? null
      : null;

  const incomplete = run.status === "COMPLETED" && run.completedNodes < run.totalNodes;
  const hasBranch = Boolean(run.integrationBranch || rootNode?.branchName);
  const nextSteps = {
    status: `swarm-it status ${shortId}`,
    logs: `swarm-it logs ${shortId}`,
    diffStat: hasBranch ? `swarm-it diff ${shortId} --stat` : null,
    diff: hasBranch ? `swarm-it diff ${shortId}` : null,
    apply:
      run.status === "COMPLETED" && !incomplete && hasBranch && !options.applyResult?.applied
        ? `swarm-it apply ${shortId}`
        : null,
    adjudicate: awaitingNode
      ? `swarm-it adjudicate --run-id ${run.id} --node-id ${awaitingNode.id} --winner <proposal-id> --rationale "<evidence>"`
      : null,
    ui: options.daemonUrl ? `${options.daemonUrl}` : null,
  };

  return CompactRunResultSchema.parse({
    ...(options.daemonUrl ? { daemonUrl: options.daemonUrl } : {}),
    run: {
      id: run.id,
      shortId,
      title: run.title,
      status: run.status,
      mode: run.mode,
      progressPct: Math.round(run.progressPct),
      durationMs: formatDurationMs(run),
      repoPath: run.repoPath ?? null,
      baseBranch: run.baseBranch,
      integrationBranch: run.integrationBranch ?? rootNode?.branchName ?? null,
      verifyCommand: run.verifyCommand ?? null,
      summary: run.summary ?? null,
      completedNodes: run.completedNodes,
      totalNodes: run.totalNodes,
      totalMemberCount: run.totalMemberCount,
      totalTokens: run.tokenUsage.totalTokens,
    },
    winner: winningProposal
      ? {
          id: winningProposal.id,
          title: winningProposal.title,
          cliType: winningProposal.cliType,
          lens: winningProposal.lens ?? null,
          couplingScore: winningProposal.couplingScore ?? null,
          oraclePassed: winningProposal.oracleResult?.passed ?? null,
          oracleExitCode: winningProposal.oracleResult?.exitCode ?? null,
          changedFiles: winningProposal.changedFiles.slice(0, 60),
        }
      : null,
    oracle,
    changedFiles,
    proposals: proposals.map(p => ({
      id: p.id,
      status: p.status,
      title: p.title,
      cliType: p.cliType,
      lens: p.lens ?? null,
      couplingScore: p.couplingScore ?? null,
      judgeScore: p.judgeScore ?? null,
      oraclePassed: p.oracleResult?.passed ?? null,
      oracleExitCode: p.oracleResult?.exitCode ?? null,
      changedFilesCount: p.changedFiles.length,
    })),
    nodes: nodes.map(n => ({
      id: n.id,
      kind: n.kind,
      title: n.title,
      status: n.status,
      branchName: n.branchName ?? null,
      oraclePassed: n.lastOracle?.passed ?? null,
      oracleExitCode: n.lastOracle?.exitCode ?? null,
    })),
    ledgerCount: ledger.length,
    ledgerRules: ledger.slice(-5).map(e => `[${e.source}] ${e.constraintRule}`),
    insights: {
      peakConcurrentMembers: insights.peakConcurrentMembers,
      oraclePassCount: insights.oraclePassCount,
      oracleFailCount: insights.oracleFailCount,
      circuitBreakCount: insights.circuitBreakCount,
      autoEscalationCount: insights.autoEscalationCount,
      recommendations: insights.recommendations.slice(0, 3).map(r => r.title),
    },
    nextSteps,
    ...(options.applyResult ? { applyResult: options.applyResult } : {}),
  });
}

export function formatNextStepsText(summary: CompactRunResult): string {
  const lines: string[] = [];
  if (summary.nextSteps.adjudicate) {
    lines.push(`  Next (adjudicate): ${summary.nextSteps.adjudicate}`);
  }
  if (summary.nextSteps.diffStat) {
    lines.push(`  Review diff:       ${summary.nextSteps.diffStat}`);
  }
  if (summary.nextSteps.apply) {
    lines.push(`  Apply branch:      ${summary.nextSteps.apply}`);
  }
  if (summary.run.status === "FAILED" || summary.run.status === "CANCELLED") {
    lines.push(`  Inspect logs:      ${summary.nextSteps.logs}`);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}
