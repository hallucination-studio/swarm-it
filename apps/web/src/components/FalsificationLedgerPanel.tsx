import type { FalsificationEntry, RunInsights, TeamRun } from "@swarm-it/protocol";
import { formatDuration, formatTokens } from "./Controls";

export function FrontierPhysicsCards({
  run,
  insights,
}: {
  run: TeamRun;
  insights: RunInsights;
}) {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens } = run.tokenUsage;
  const denom = Math.max(1, inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens);
  const outShare = Math.round((outputTokens / denom) * 100);
  const inShare = Math.round((inputTokens / denom) * 100);
  const cacheShare = Math.max(0, 100 - outShare - inShare);

  return (
    <section className="grid gap-4 lg:grid-cols-3" aria-label="Frontier Physics KPIs">
      {/* Card 1: Stateless Pulse Pool & Frontier Width */}
      <div className="figure-mat">
        <article className="figure-card flex flex-col justify-between space-y-3">
          <div>
            <div className="bar">
              <span className="caption">Frontier Concurrency</span>
              <span className="font-mono text-xs text-[#7C786F]">
                Cap N=<strong className="text-[#141413]">{run.maxConcurrency}</strong> · Peak{" "}
                <strong className="text-[#141413]">{run.peakConcurrentMembers}</strong>
              </span>
            </div>
            <div className="mt-1 font-mono text-xl font-semibold text-[#141413]">
              {run.activeMemberCount} active / {run.totalMemberCount} pulses
            </div>
          </div>

          <div className="space-y-1.5 rounded-lg border border-[#EAE6DC] bg-[#F7F5EE] p-2.5 font-mono text-[11px] text-[#57544D]">
            <div className="flex justify-between">
              <span>Ready frontier width:</span>
              <strong className="text-[#141413]">{insights.readyFrontierWidth}</strong>
            </div>
            <div className="flex justify-between">
              <span>Graph topology:</span>
              <strong className="text-[#141413]">
                {insights.orNodeCount} OR · {insights.andNodeCount} AND · {insights.leafNodeCount} LEAF
              </strong>
            </div>
            <div className="flex justify-between">
              <span>Serial setup (t₀):</span>
              <strong className="text-[#141413]">{formatDuration(run.setupDurationMs)}</strong>
            </div>
          </div>
        </article>
      </div>

      {/* Card 2: External Oracle Gates & Loop Breakers */}
      <div className="figure-mat">
        <article className="figure-card flex flex-col justify-between space-y-3">
          <div>
            <div className="bar">
              <span className="caption">Oracle Gate &amp; Loop Breakers</span>
              <span className="font-mono text-xs text-[#6E6A61]">
                Tool error:{" "}
                <strong className={insights.errorRate > 0.15 ? "text-[#9E2E1F]" : "text-[#191816]"}>
                  {(insights.errorRate * 100).toFixed(1)}%
                </strong>
              </span>
            </div>
            <div className="mt-1 font-mono text-xl font-semibold text-[#141413]">
              {insights.oraclePassCount} Verified · {insights.oracleFailCount} Rejected
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="grid grid-cols-3 gap-1.5 rounded-lg border border-[#EAE6DC] bg-[#F7F5EE] p-2 font-mono text-[11px]">
              <div>
                <div className="text-[10px] text-[#7C786F]">Circuit Breaks</div>
                <strong className="text-sm text-[#9E2E1F]">{insights.circuitBreakCount}</strong>
              </div>
              <div>
                <div className="text-[10px] text-[#7C786F]">Auto OR Splits</div>
                <strong className="text-sm text-[#5B21B6]">{insights.autoEscalationCount}</strong>
              </div>
              <div>
                <div className="text-[10px] text-[#7C786F]">Pruned Paths</div>
                <strong className="text-sm text-[#2D6A4F]">{insights.falsificationPrunedCount}</strong>
              </div>
            </div>

            {insights.recommendations.length > 0 && (
              <p className="rounded-lg border border-[#DFDBD0] bg-[#F3F1E9] px-2.5 py-1 text-[11px] text-[#4A4740]">
                <strong>{insights.recommendations[0]!.title}:</strong> {insights.recommendations[0]!.detail}
              </p>
            )}
          </div>
        </article>
      </div>

      {/* Card 3: Token & Cache Economics */}
      <div className="figure-mat">
        <article className="figure-card flex flex-col justify-between space-y-3">
          <div>
            <div className="bar">
              <span className="caption">Token Consumption</span>
              <span className="font-mono text-xs text-[#6E6A61]">
                Cache hit: <strong className="text-[#2D6A4F]">{Math.round(insights.cacheHitRatio * 100)}%</strong>
              </span>
            </div>
            <div className="mt-1 font-mono text-xl font-semibold text-[#141413]">
              {formatTokens(totalTokens)} Total Tokens
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex h-3 w-full overflow-hidden rounded-sm bg-[#E8E4D9]">
              {outShare > 0 && (
                <div style={{ width: `${outShare}%`, backgroundColor: "#C6613F" }} title="Output" />
              )}
              {inShare > 0 && (
                <div style={{ width: `${inShare}%`, backgroundColor: "#E2A387" }} title="Uncached Input" />
              )}
              {cacheShare > 0 && totalTokens > 0 && (
                <div style={{ width: `${cacheShare}%`, backgroundColor: "#B8B2A2" }} title="Cached Context" />
              )}
            </div>

            <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-[#57544D]">
              <span>Input: <strong className="text-[#191816]">{formatTokens(inputTokens)}</strong></span>
              <span>Output: <strong className="text-[#191816]">{formatTokens(outputTokens)}</strong></span>
              <span>Cache Read: <strong className="text-[#191816]">{formatTokens(cacheReadTokens)}</strong></span>
              {cacheWriteTokens > 0 && (
                <span>Cache Write: <strong className="text-[#191816]">{formatTokens(cacheWriteTokens)}</strong></span>
              )}
            </div>

            <div className="font-mono text-[11px] text-[#6E6A61]">
              Tokens / verified node:{" "}
              <strong className="text-[#191816]">
                {insights.avgTokensPerCompletedNode > 0 ? formatTokens(insights.avgTokensPerCompletedNode) : "—"}
              </strong>
            </div>
          </div>
        </article>
      </div>
    </section>
  );
}

export function FalsificationLedgerPanel({
  ledger,
}: {
  ledger: FalsificationEntry[];
}) {
  return (
    <section className="panel space-y-3" aria-label="Falsification Ledger">
      <div className="bar">
        <h3>
          Falsification &amp; Tradeoff Ledger
          <span className="count">{ledger.length}</span>
        </h3>
        <span className="text-[11px] text-[#7C786F]">
          Injected into every fresh pulse so dead ends are never repeated
        </span>
      </div>

      {ledger.length === 0 ? (
        <p className="empty py-4">
          No falsified hypotheses or rejected branches yet.
        </p>
      ) : (
        <ul className="space-y-2">
          {ledger.map(entry => (
            <li key={entry.id} className="space-y-1 rounded-xl border border-[#E2DDD0] bg-[#FFFFFF] p-3">
              <div className="bar">
                <span className="rounded border border-[#B83B2A]/30 bg-[#FDF1EF] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#9E2E1F]">
                  {entry.source}
                </span>
                <span className="font-mono text-[10.5px] text-[#7C786F]">
                  {new Date(entry.createdAt).toLocaleTimeString()}
                </span>
              </div>
              <div className="text-xs font-semibold text-[#141413]">{entry.constraintRule}</div>
              <p className="font-mono text-[11px] text-[#57544D]">Evidence: {entry.evidence}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
