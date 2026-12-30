import { useState } from "react";
import type { FrontierNode, NodeProposal, RunMember } from "@swarm-it/protocol";
import type { SwarmApiClient } from "../lib/api";
import { Action, Icon } from "./Controls";
import { StatusBadge } from "./StatusBadge";

export function FrontierGraphPanel({
  api,
  runId,
  nodes,
  proposals,
  members,
  selectedNodeId,
  onSelectNode,
  onRefresh,
}: {
  api?: SwarmApiClient;
  runId: string;
  nodes: FrontierNode[];
  proposals: NodeProposal[];
  members: RunMember[];
  selectedNodeId?: string | null;
  onSelectNode?: (nodeId: string | null) => void;
  onRefresh: () => void;
}) {
  const [rationaleDrafts, setRationaleDrafts] = useState<Record<string, string>>({});

  const visibleNodes = nodes.filter(n => n.status !== "SUPERSEDED");
  const childrenMap = new Map<string | null, FrontierNode[]>();
  const byId = new Map(visibleNodes.map(n => [n.id, n]));

  for (const node of visibleNodes) {
    const parentKey = node.parentNodeId && byId.has(node.parentNodeId) ? node.parentNodeId : null;
    const list = childrenMap.get(parentKey) ?? [];
    list.push(node);
    childrenMap.set(parentKey, list);
  }

  const proposalsByNode = new Map<string, NodeProposal[]>();
  for (const p of proposals) {
    const list = proposalsByNode.get(p.nodeId) ?? [];
    list.push(p);
    proposalsByNode.set(p.nodeId, list);
  }

  function renderNodeTree(node: FrontierNode, indent: number) {
    const nodeProposals = proposalsByNode.get(node.id) ?? [];
    const nodePulses = members.filter(m => m.nodeId === node.id);
    const children = childrenMap.get(node.id) ?? [];
    const isSelected = selectedNodeId === node.id;
    const canAdjudicate = Boolean(
      api &&
      node.kind === "OR" &&
      !node.winningProposalId &&
      nodeProposals.length > 0 &&
      node.status !== "COMPLETED" &&
      node.status !== "FAILED",
    );
    const canEscalate = Boolean(
      api &&
      node.kind === "LEAF" &&
      (node.status === "READY" || node.status === "RUNNING"),
    );

    const depTitles = node.dependsOnNodeIds
      .map(id => byId.get(id)?.title)
      .filter((t): t is string => Boolean(t));

    return (
      <div key={node.id} className="space-y-2.5" style={indent > 0 ? { marginLeft: `${Math.min(indent, 4) * 1.25}rem` } : undefined}>
        <article
          onClick={() => onSelectNode?.(isSelected ? null : node.id)}
          className={`cursor-pointer rounded-xl border p-4 transition-all ${
            node.status === "AWAITING_ADJUDICATION"
              ? "border-[#8B5CF6] bg-[#FAF8FF]"
              : isSelected
                ? "border-[#C6613F] bg-[#FBF3EF]"
                : "border-[#E2DDD0] bg-[#FFFFFF] hover:border-[#C5BFAF]"
          }`}
        >
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="row min-w-0 flex-1">
                <StatusBadge value={node.kind} />
                <StatusBadge value={node.status} />
                <strong className="text-sm text-[#141413]">{node.title}</strong>
                {node.autoEscalated && (
                  <span className="rounded-md border border-[#8B5CF6]/40 bg-[#F5F3FF] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[#5B21B6]">
                    Auto-Escalated Breakout
                  </span>
                )}
              </div>

              <div className="row shrink-0 text-[11px]" onClick={e => e.stopPropagation()}>
                <span className="font-mono text-[#7C786F]">
                  Pulses: <strong className="text-[#141413]">{nodePulses.length}</strong>
                  {node.attemptCount > 0 ? ` · Retries: ${node.attemptCount}` : ""}
                </span>
                {canEscalate && api && (
                  <Action
                    className="ghost px-2.5 py-0.5 text-[11px]"
                    onClick={async () => {
                      await api.escalateNode(runId, node.id, {
                        reason: "Manually escalated to parallel OR tournament from UI",
                        candidateCount: 3,
                        hypotheses: [],
                      });
                      onRefresh();
                    }}
                  >
                    Escalate to OR
                  </Action>
                )}
              </div>
            </div>

            {/* Frozen Contract & Dependency Badges */}
            <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
              {node.contract.allowedPaths.length > 0 && (
                <span className="tag">
                  Scope: {node.contract.allowedPaths.join(", ")}
                </span>
              )}
              {node.contract.verifyCommand && (
                <span className="rounded-md border border-[#2D6A4F]/30 bg-[#EDF6F1] px-2 py-0.5 text-[#1F513A]">
                  Oracle: {node.contract.verifyCommand}
                </span>
              )}
              {node.branchName && (
                <span className="tag">⎇ {node.branchName}</span>
              )}
              {depTitles.length > 0 && (
                <span className="tag">Depends on: {depTitles.join(", ")}</span>
              )}
            </div>

            {node.contract.interfaceSpec && (
              <details className="text-xs" onClick={e => e.stopPropagation()}>
                <summary className="cursor-pointer font-mono text-[11px] text-[#6E6A61] hover:text-[#141413]">
                  Frozen Interface Contract
                </summary>
                <pre className="mt-1.5 max-h-36 overflow-auto rounded-lg border border-[#E2DDD0] bg-[#FAF9F5] p-2.5 font-mono text-[11px] whitespace-pre-wrap text-[#191816]">
                  {node.contract.interfaceSpec}
                </pre>
              </details>
            )}

            {node.adjudicationRationale && (
              <div className="rounded-lg border border-[#2D6A4F]/25 bg-[#EDF6F1]/70 px-3 py-2 text-xs text-[#1F513A]">
                <strong>Selected Rationale:</strong> {node.adjudicationRationale}
              </div>
            )}

            {node.summary && node.summary !== node.adjudicationRationale && (
              <p className="text-xs leading-relaxed text-[#3D3C38]">{node.summary}</p>
            )}

            {node.lastOracle && (
              <div
                className={`rounded-lg border px-3 py-2 text-xs ${
                  node.lastOracle.passed
                    ? "border-[#2D6A4F]/30 bg-[#EDF6F1] text-[#1F513A]"
                    : "border-[#B83B2A]/35 bg-[#FDF1EF] text-[#9E2E1F]"
                }`}
                onClick={e => e.stopPropagation()}
              >
                <div className="bar">
                  <span className="font-mono font-semibold">
                    External Oracle {node.lastOracle.passed ? "PASSED" : "REJECTED"} (exit {node.lastOracle.exitCode})
                  </span>
                  {node.lastOracle.command && (
                    <code className="font-mono text-[11px]">{node.lastOracle.command}</code>
                  )}
                </div>
                {node.lastOracle.violatedPaths.length > 0 && (
                  <p className="mt-1 font-mono text-[11px]">
                    Violated scope: {node.lastOracle.violatedPaths.join(", ")}
                  </p>
                )}
                {node.lastOracle.output && (
                  <pre className="mt-1 max-h-24 overflow-auto font-mono text-[11px] whitespace-pre-wrap opacity-90">
                    {node.lastOracle.output}
                  </pre>
                )}
              </div>
            )}

            {/* Competing Proposals Arena inside OR Nodes */}
            {node.kind === "OR" && (
              <div className="space-y-2.5 border-t border-[#ECE8DC] pt-3" onClick={e => e.stopPropagation()}>
                <div className="bar">
                  <span className="caption">
                    Competing OR Schemes ({nodeProposals.length} / {node.candidateCount} submitted)
                  </span>
                  {canAdjudicate && (
                    <span className="font-mono text-[11px] font-semibold text-[#5B21B6]">
                      Ready for Adjudication
                    </span>
                  )}
                </div>

                {canAdjudicate && (
                  <input
                    aria-label={`Adjudication rationale for ${node.title}`}
                    value={rationaleDrafts[node.id] ?? ""}
                    onChange={e => setRationaleDrafts(prev => ({ ...prev, [node.id]: e.target.value }))}
                    placeholder="Optional selection rationale before picking winning scheme…"
                    className="w-full bg-[#FFFFFF] text-xs"
                  />
                )}

                {nodeProposals.length === 0 ? (
                  <p className="text-xs text-[#7C786F]">
                    Isolated exploration pulses are spiking competing schemes in parallel worktrees…
                  </p>
                ) : (
                  <div className="grid gap-2.5 md:grid-cols-2">
                    {nodeProposals.map(prop => (
                      <div
                        key={prop.id}
                        className={`flex flex-col justify-between space-y-2 rounded-xl border p-3 ${
                          prop.status === "SELECTED"
                            ? "border-[#2D6A4F] bg-[#F2FAF5]"
                            : prop.status === "REJECTED"
                              ? "border-[#E2DDD0] bg-[#F7F5EE] opacity-75"
                              : "border-[#DFDBD0] bg-[#FAF9F5]"
                        }`}
                      >
                        <div className="space-y-1.5">
                          <div className="bar">
                            <strong className="text-xs text-[#141413]">{prop.title}</strong>
                            <StatusBadge value={prop.status} />
                          </div>
                          <div className="flex flex-wrap gap-1.5 font-mono text-[10.5px] text-[#6E6A61]">
                            <span className="tag">{prop.cliType}</span>
                            <span className={prop.oracleResult && !prop.oracleResult.passed ? "tag text-[#9E2E1F]" : "tag"}>
                              {prop.oracleResult
                                ? `Oracle ${prop.oracleResult.passed ? "PASS" : "FAIL"} (exit ${prop.oracleResult.exitCode})`
                                : "No Oracle result"}
                            </span>
                            {prop.lens && <span className="tag">{prop.lens}</span>}
                            {prop.couplingScore != null && (
                              <span className="rounded border border-[#2D6A4F]/30 bg-[#EDF6F1] px-1.5 py-0.5 text-[#1F513A]">
                                Decoupling {prop.couplingScore}/10
                              </span>
                            )}
                            {prop.judgeScore != null && (
                              <span className="tag">Judge {prop.judgeScore}/100</span>
                            )}
                          </div>
                          <p className="text-xs leading-relaxed text-[#3D3C38]">{prop.summary}</p>
                          {prop.oracleResult?.output && (
                            <details className="text-xs" onClick={event => event.stopPropagation()}>
                              <summary className="cursor-pointer">Verification output</summary>
                              <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all">{prop.oracleResult.output}</pre>
                            </details>
                          )}
                          {prop.changedFiles.length > 0 && (
                            <p className="font-mono text-[10.5px] text-[#6E6A61]">
                              Spike files ({prop.diffSummary ?? prop.changedFiles.length}): {prop.changedFiles.join(", ")}
                            </p>
                          )}
                          {prop.proposedSlices.length > 0 && (
                            <p className="font-mono text-[10.5px] text-[#1F4368]">
                              AND Fission ({prop.proposedSlices.length}): {prop.proposedSlices.map(s => s.title).join(" · ")}
                            </p>
                          )}
                          {prop.judgeCritique && (
                            <p className="text-[11px] italic text-[#57544D]">Judge: {prop.judgeCritique}</p>
                          )}
                        </div>

                        {canAdjudicate && api && (
                          <div className="pt-1">
                            <Action
                              className="primary w-full justify-center py-1.5 text-xs"
                              onClick={async () => {
                                await api.adjudicateNode(runId, node.id, {
                                  winningProposalId: prop.id,
                                  rationale:
                                    rationaleDrafts[node.id]?.trim() ||
                                    `Selected "${prop.title}" for contract freeze & parallel execution.`,
                                  critiques: [],
                                });
                                onRefresh();
                              }}
                            >
                              Select Winner &amp; Freeze Contract
                            </Action>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </article>

        {children.length > 0 && (
          <div className="space-y-2.5 border-l-2 border-[#DFDBD0] pl-3">
            {children.map(child => renderNodeTree(child, indent + 1))}
          </div>
        )}
      </div>
    );
  }

  const roots = childrenMap.get(null) ?? [];

  return (
    <section className="panel space-y-4" aria-label="AND-OR Frontier Graph">
      <div className="bar">
        <h3>
          <Icon name="spark" />
          AND-OR Frontier Graph
          <span className="count">{visibleNodes.length}</span>
        </h3>
        <span className="text-[11px] text-[#7C786F]">
          OR = parallel scheme tournament · AND = decoupled contract fission
        </span>
      </div>

      {roots.length === 0 ? (
        <p className="empty py-6">
          External webhook run without frontier nodes. Inspect stateless pulses on the right.
        </p>
      ) : (
        <div className="space-y-3">
          {roots.map(root => renderNodeTree(root, 0))}
        </div>
      )}
    </section>
  );
}
