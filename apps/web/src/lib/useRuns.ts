import { useEffect, useRef, useState } from "react";
import type {
  FalsificationEntry,
  FrontierNode,
  NodeProposal,
  RunEventRecord,
  RunInsights,
  RunMember,
  TeamRun,
} from "@swarm-it/protocol";
import type { SwarmApiClient } from "./api";
import type { SwarmWsClient } from "./ws";

const MAX_MEMBER_OUTPUT = 64 * 1024;
const MAX_EVENTS = 500;

function capOutput(value: string) {
  return value.length > MAX_MEMBER_OUTPUT ? value.slice(-MAX_MEMBER_OUTPUT) : value;
}

function appendOutput(prev: string | undefined, chunk: string) {
  return capOutput((prev ?? "") + chunk);
}

export function upsert<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some(x => x.id === item.id)
    ? items.map(x => (x.id === item.id ? item : x))
    : [...items, item];
}

export function upsertFront<T extends { id: string }>(items: T[], item: T, limit?: number): T[] {
  const next = items.some(x => x.id === item.id)
    ? items.map(x => (x.id === item.id ? item : x))
    : [item, ...items];
  return limit ? next.slice(0, limit) : next;
}

export function isActiveRunStatus(status: TeamRun["status"]) {
  return status === "QUEUED" || status === "RUNNING" || status === "AWAITING_HUMAN";
}

export function computeFallbackInsights(
  run: TeamRun,
  nodes: FrontierNode[],
  ledger: FalsificationEntry[],
  members: RunMember[],
): RunInsights {
  const totalCalls = members.reduce((sum, m) => sum + m.toolCallCount, 0);
  const totalErrors = members.reduce((sum, m) => sum + m.errorCount, 0);
  const { inputTokens, outputTokens, cacheReadTokens } = run.tokenUsage;
  const inputPlusCache = inputTokens + cacheReadTokens;
  const cacheHitRatio = inputPlusCache > 0 ? Math.min(1, cacheReadTokens / inputPlusCache) : 0;
  const outputToInputRatio = inputTokens > 0 ? outputTokens / inputTokens : 0;
  const errorRate = totalCalls > 0 ? totalErrors / totalCalls : 0;
  const completedNodes = Math.max(run.completedNodes, nodes.filter(n => n.status === "COMPLETED").length);
  const avgTokensPerCompletedNode = completedNodes > 0
    ? Math.round(run.tokenUsage.totalTokens / completedNodes)
    : 0;
  const elapsedMs = Math.max(
    1,
    (run.completedAt ? Date.parse(run.completedAt) : Date.now()) - Date.parse(run.createdAt),
  );
  const setupSharePct = run.setupDurationMs != null
    ? Math.min(100, Math.max(0, (run.setupDurationMs / elapsedMs) * 100))
    : 0;

  return {
    runId: run.id,
    peakConcurrentMembers: run.peakConcurrentMembers,
    readyFrontierWidth: run.readyNodes,
    orNodeCount: nodes.filter(n => n.kind === "OR").length,
    andNodeCount: nodes.filter(n => n.kind === "AND").length,
    leafNodeCount: nodes.filter(n => n.kind === "LEAF").length,
    oraclePassCount: nodes.filter(n => n.lastOracle?.passed).length,
    oracleFailCount: nodes.filter(n => n.lastOracle && !n.lastOracle.passed).length,
    circuitBreakCount: run.circuitBreakCount,
    autoEscalationCount: run.autoEscalationCount,
    falsificationPrunedCount: ledger.length || run.falsificationCount,
    hedgedPulseCount: run.hedgedPulseCount ?? 0,
    avgTokensPerCompletedNode,
    cacheHitRatio,
    outputToInputRatio,
    errorRate,
    setupSharePct,
    recommendations: [],
  };
}

export function shouldAutoSelectNewRun({
  incoming,
  currentSelected,
  pinnedRunId,
  currentMemberCount,
  currentEventCount,
}: {
  incoming: TeamRun;
  currentSelected?: TeamRun;
  pinnedRunId: string | null;
  currentMemberCount: number;
  currentEventCount: number;
}): boolean {
  if (!currentSelected) return true;
  if (currentSelected.id === incoming.id) return false;
  if (
    currentSelected.status === "QUEUED" &&
    currentMemberCount === 0 &&
    currentEventCount === 0
  ) {
    return incoming.status === "RUNNING" || !pinnedRunId;
  }
  if (pinnedRunId && pinnedRunId === currentSelected.id && isActiveRunStatus(currentSelected.status)) {
    return false;
  }
  return incoming.status === "RUNNING";
}

export function useRunDetail(
  api: SwarmApiClient | undefined,
  ws: SwarmWsClient | undefined,
  selected: TeamRun | undefined,
  revision: number,
) {
  const id = selected?.id;
  const [detailRun, setDetailRun] = useState<TeamRun>();
  const [nodes, setNodes] = useState<FrontierNode[]>([]);
  const [proposals, setProposals] = useState<NodeProposal[]>([]);
  const [ledger, setLedger] = useState<FalsificationEntry[]>([]);
  const [members, setMembers] = useState<RunMember[]>([]);
  const [events, setEvents] = useState<RunEventRecord[]>([]);
  const [insights, setInsights] = useState<RunInsights>();
  const [memberOutputs, setMemberOutputs] = useState<Record<string, string>>({});
  const memberOutputsRef = useRef(memberOutputs);
  const fetchedOutputsRef = useRef<Set<string>>(new Set());
  const [errors, setErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(Boolean(id));
  const [reload, setReload] = useState(0);
  const pending = useRef<Array<() => void> | null>(null);

  function apply(change: () => void) {
    pending.current?.push(change);
    change();
  }

  useEffect(() => {
    memberOutputsRef.current = memberOutputs;
  }, [memberOutputs]);

  useEffect(() => {
    memberOutputsRef.current = {};
    setMemberOutputs({});
    setDetailRun(undefined);
    setNodes([]);
    setProposals([]);
    setLedger([]);
    setMembers([]);
    setEvents([]);
    setInsights(undefined);
  }, [id]);

  useEffect(() => {
    if (!ws || !id) return;
    const stop = ws.listen(event => {
      switch (event.type) {
        case "run.created":
        case "run.updated":
          if (event.run.id !== id) return;
          apply(() => {
            setDetailRun(event.run);
            if (event.type === "run.updated" && event.insights) {
              setInsights(event.insights);
            }
          });
          break;
        case "node.updated":
          if (event.runId !== id) return;
          apply(() => setNodes(items => upsert(items, event.node)));
          break;
        case "proposal.updated":
          if (event.runId !== id) return;
          apply(() => setProposals(items => upsert(items, event.proposal)));
          break;
        case "ledger.created":
          if (event.runId !== id) return;
          apply(() => setLedger(items => upsert(items, event.entry)));
          break;
        case "member.updated":
          if (event.runId !== id) return;
          apply(() => setMembers(items => upsert(items, event.member)));
          break;
        case "run.event":
          if (event.runId !== id) return;
          apply(() => setEvents(items => upsertFront(items, event.event, MAX_EVENTS)));
          break;
        case "member.pty_snapshot":
          if (event.runId !== id) return;
          setMemberOutputs(prev => ({ ...prev, [event.memberId]: capOutput(event.output) }));
          break;
        case "member.pty_data":
          if (event.runId !== id) return;
          setMemberOutputs(prev => ({ ...prev, [event.memberId]: appendOutput(prev[event.memberId], event.chunk) }));
          break;
      }
    });
    ws.subscribe(id);
    return () => {
      stop();
      ws.unsubscribe(id);
    };
  }, [ws, id]);

  useEffect(() => {
    return () => { fetchedOutputsRef.current = new Set(); };
  }, [api, id, revision, reload]);

  useEffect(() => {
    if (!api || !id) return;
    const fetched = fetchedOutputsRef.current;
    for (const m of members) {
      if (m.runId !== id || memberOutputsRef.current[m.id] || fetched.has(m.id)) continue;
      fetched.add(m.id);
      void api.getMemberOutput(m.id).then(res => {
        if (fetched !== fetchedOutputsRef.current || !res.output) return;
        setMemberOutputs(prev => (prev[m.id] ? prev : { ...prev, [m.id]: capOutput(res.output) }));
      }).catch(() => {});
    }
  }, [api, id, members, revision, reload]);

  useEffect(() => {
    if (!api || !id) return;
    const controller = new AbortController();
    let active = true;
    setErrors([]);
    setLoading(true);
    pending.current = [];
    api.getRunDetail(id, controller.signal).then(result => {
      if (!active) return;
      setDetailRun(result.run);
      setNodes(result.nodes ?? []);
      setProposals(result.proposals ?? []);
      setLedger(result.ledger ?? []);
      setMembers(result.members);
      setEvents([...result.events].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
      setInsights(result.insights);
      pending.current?.forEach(change => change());
    }).catch(err => {
      if (active && !controller.signal.aborted) {
        setErrors(list => [...list, err instanceof Error ? err.message : String(err)]);
      }
    }).finally(() => {
      if (!active) return;
      pending.current = null;
      setLoading(false);
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [api, id, revision, reload]);

  const effectiveRun = detailRun ?? selected;
  const effectiveInsights = insights
    ?? (effectiveRun ? computeFallbackInsights(effectiveRun, nodes, ledger, members) : undefined);

  return {
    run: effectiveRun,
    nodes,
    proposals,
    ledger,
    members,
    events,
    insights: effectiveInsights,
    memberOutputs,
    loading,
    errors,
    refresh: () => setReload(n => n + 1),
    onMemberUpdated: (member: RunMember) => apply(() => setMembers(items => upsert(items, member))),
    onNodeUpdated: (node: FrontierNode) => apply(() => setNodes(items => upsert(items, node))),
    onProposalUpdated: (proposal: NodeProposal) => apply(() => setProposals(items => upsert(items, proposal))),
    onLedgerCreated: (entry: FalsificationEntry) => apply(() => setLedger(items => upsert(items, entry))),
    onRunUpdated: (run: TeamRun) => apply(() => setDetailRun(run)),
  };
}

export type RunData = ReturnType<typeof useRunDetail>;
