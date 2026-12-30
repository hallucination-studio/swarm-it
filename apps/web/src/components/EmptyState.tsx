export function EmptyState() {
  return (
    <div className="space-y-5">
      <section className="grid gap-4 md:grid-cols-3" aria-label="Observability summary">
        <div className="figure-mat">
          <article className="figure-card space-y-2">
            <div className="bar">
              <span className="caption">Overall Progress</span>
              <strong className="font-mono text-base text-[#191816]">0%</strong>
            </div>
            <div
              role="progressbar"
              aria-label="Overall Progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={0}
              className="h-2 w-full overflow-hidden rounded-full bg-[#E5E1D5]"
            >
              <div className="h-full w-0 bg-[#C6613F] transition-all" />
            </div>
            <p className="text-xs text-[#6E6A61]">0% Overall Progress · Ready to compile AND-OR frontier</p>
          </article>
        </div>

        <div className="figure-mat">
          <article className="figure-card space-y-1.5">
            <span className="caption">Stateless Pulse Pool</span>
            <div className="font-mono text-xl font-semibold text-[#141413]">0 Active Pulses</div>
            <p className="text-xs text-[#6E6A61]">0 active / 0 total · Ephemeral clean-context executions</p>
          </article>
        </div>

        <div className="figure-mat">
          <article className="figure-card space-y-1.5">
            <span className="caption">Token Consumption</span>
            <div className="font-mono text-xl font-semibold text-[#141413]">0 Total Tokens</div>
            <p className="text-xs text-[#6E6A61]">Input: 0 · Output: 0 · Cache Read: 0 · Falsifications: 0</p>
          </article>
        </div>
      </section>

      <section className="panel space-y-3">
        <div className="bar">
          <h3>AND-OR Frontier &amp; Stateless Pulse Protocol</h3>
          <span className="tag">Deterministic Oracle Gate</span>
        </div>
        <div className="grid gap-3 md:grid-cols-[2fr_1fr]">
          <div className="min-w-0 rounded-xl border border-[#DFDBD0] bg-[#F3F1E9] p-3">
            <div className="caption mb-1.5">CLI quickstart</div>
            <p className="mb-2 text-xs leading-relaxed text-[#57544D]">
              Run setup in your repository. Replace the ellipsis with your task and use <code>pnpm test</code> to verify changes before applying them.
            </p>
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-[#191816]">
              <code>swarm-it setup</code>{"\n"}
              <code>{'swarm-it start -m and -v "pnpm test" --wait --apply "..."'}</code>{"\n"}
              <code>swarm-it list</code>
            </pre>
          </div>
          <div className="min-w-0 rounded-xl border border-[#DFDBD0] bg-[#F3F1E9] p-3">
            <div className="caption mb-1.5">Agent Skill</div>
            <p className="mb-2 text-xs leading-relaxed text-[#57544D]">
              Check the swarm-it skill for dsh / codex / anti, then ask your agent to use it for your task.
            </p>
            <code className="font-mono text-xs text-[#191816]">swarm-it skills status</code>
          </div>
        </div>
      </section>
    </div>
  );
}
