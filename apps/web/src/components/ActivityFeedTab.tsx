import type { RunData } from "../lib/useRuns";
import { cleanEventSummary } from "../lib/sanitize";
import { formatDuration, formatTokens, Icon } from "./Controls";
import { FalsificationLedgerPanel } from "./FalsificationLedgerPanel";

export function ActivityFeedTab({ data }: { data: RunData }) {
  const { members, ledger, events } = data;
  const memberName = (id?: string | null) => members.find(m => m.id === id)?.name;

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
      <FalsificationLedgerPanel ledger={ledger} />

      <section className="panel space-y-3">
        <div className="bar">
          <h3>
            <Icon name="activity" />
            Lifecycle, Oracle &amp; Hook Telemetry
            <span className="count">{events.length}</span>
          </h3>
        </div>
        {events.length === 0 ? (
          <p className="empty py-6">No run events recorded yet.</p>
        ) : (
          <ol className="timeline">
            {events.map(event => {
              const owner = memberName(event.memberId);
              const cleaned = cleanEventSummary(event.kind, event.summary);
              const showWork = Boolean(event.currentWork && event.currentWork !== cleaned);
              return (
                <li key={event.id}>
                  <div className="bar">
                    <div className="row">
                      <span className="tag text-[#9E4527]">{event.kind}</span>
                      {owner && <strong className="text-xs text-[#141413]">{owner}</strong>}
                      {event.toolName && <span className="tag">{event.toolName}</span>}
                      {event.decisionAction && (
                        <span
                          className={`tag ${
                            event.decisionAction === "deny" || event.decisionAction === "block"
                              ? "text-[#9E2E1F]"
                              : "text-[#23573F]"
                          }`}
                        >
                          {event.decisionAction}
                        </span>
                      )}
                    </div>
                    <span className="font-mono text-[11px] text-[#7C786F]">
                      {new Date(event.createdAt).toLocaleTimeString()}
                    </span>
                  </div>
                  <p className="text-xs text-[#2C2B28]">{cleaned}</p>
                  {event.errorText && (
                    <p className="font-mono text-[11px] text-[#9E2E1F]">Error: {event.errorText}</p>
                  )}
                  {event.detail && (
                    <details className="text-[11px] text-[#57544D]">
                      <summary className="cursor-pointer font-mono text-[10.5px] text-[#7C786F] hover:text-[#141413]">
                        View trace payload
                      </summary>
                      <pre className="mt-1 max-h-48 overflow-auto rounded-lg border border-[#E2DDD0] bg-[#FAF9F5] p-2 font-mono text-[11px] whitespace-pre-wrap break-words text-[#191816]">
                        {event.detail}
                      </pre>
                    </details>
                  )}
                  {(showWork || (event.tokenDelta && event.tokenDelta.totalTokens > 0) || event.durationMs != null) && (
                    <div className="row text-[11px] text-[#6E6A61]">
                      {showWork && <span>Focus: {event.currentWork}</span>}
                      {showWork && ((event.tokenDelta && event.tokenDelta.totalTokens > 0) || event.durationMs != null) && (
                        <span>·</span>
                      )}
                      {event.tokenDelta && event.tokenDelta.totalTokens > 0 && (
                        <span className="font-mono font-medium text-[#2D6A4F]">
                          +{formatTokens(event.tokenDelta.totalTokens)} tokens
                        </span>
                      )}
                      {event.tokenDelta && event.tokenDelta.totalTokens > 0 && event.durationMs != null && (
                        <span>·</span>
                      )}
                      {event.durationMs != null && (
                        <span className="font-mono">{formatDuration(event.durationMs)}</span>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
