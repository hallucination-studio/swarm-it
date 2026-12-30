import { useEffect, useState } from "react";
import type { WorktreeDiff } from "@swarm-it/protocol";
import type { SwarmApiClient } from "../lib/api";
import type { RunData } from "../lib/useRuns";
import { errorText, Icon } from "./Controls";

export function WorktreeTab({ api, data }: { api: SwarmApiClient; data: RunData }) {
  const hasRunIntegration = Boolean(data.run?.repoPath && data.run?.integrationBranch);
  const worktreeMembers = data.members.filter(m => Boolean(m.worktreePath));
  const defaultTarget = hasRunIntegration ? "__RUN_INTEGRATION__" : (worktreeMembers[0]?.id ?? "");
  const [target, setTarget] = useState(defaultTarget);

  const effectiveTarget =
    target === "__RUN_INTEGRATION__" && hasRunIntegration
      ? "__RUN_INTEGRATION__"
      : (worktreeMembers.find(m => m.id === target)?.id ?? defaultTarget);

  return (
    <>
      <div className="bar">
        <h2>Verified Branch &amp; Pulse Worktree Diffs</h2>
        {(hasRunIntegration || worktreeMembers.length > 0) && (
          <label className="row">
            Target
            <select
              aria-label="Worktree member"
              value={effectiveTarget}
              onChange={e => setTarget(e.target.value)}
            >
              {hasRunIntegration && (
                <option value="__RUN_INTEGRATION__">
                  Integrated Frontier ({data.run!.integrationBranch})
                </option>
              )}
              {worktreeMembers.map(m => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      {effectiveTarget ? (
        <DiffViewer
          key={effectiveTarget}
          loadDiff={() =>
            effectiveTarget === "__RUN_INTEGRATION__"
              ? api.getRunDiff(data.run!.id)
              : api.getWorktreeDiff(effectiveTarget)
          }
        />
      ) : (
        <p className="panel empty">No isolated git worktrees reported for this run.</p>
      )}
    </>
  );
}

function DiffViewer({ loadDiff }: { loadDiff: () => Promise<WorktreeDiff> }) {
  const [diff, setDiff] = useState<WorktreeDiff>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setError("");
    loadDiff()
      .then(data => { if (active) setDiff(data); })
      .catch(err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [revision]);

  return (
    <>
      {error && (
        <div className="warning row" role="alert">
          {error}
          <button type="button" onClick={() => setRevision(n => n + 1)}>Retry</button>
        </div>
      )}
      {diff && (
        <>
          <section className="panel space-y-2">
            <div className="bar">
              <h3>
                <Icon name="branch" />
                {diff.branchName} → {diff.baseBranch}
                <span className="tag">{diff.aheadCommits} commits ahead</span>
              </h3>
              <button type="button" onClick={() => setRevision(n => n + 1)}>Refresh diff</button>
            </div>
          </section>
          <div className="grid gap-4 lg:grid-cols-[17rem_minmax(0,1fr)]">
            <section className="panel space-y-3">
              <h3>Changed files <span className="count">{diff.files.length}</span></h3>
              {diff.files.map(file => (
                <div className="row font-mono text-xs" key={file.path}>
                  <span className={`badge ${file.status === "A" ? "border-emerald-700/30 bg-emerald-50 text-emerald-800" : file.status === "D" ? "border-rose-700/30 bg-rose-50 text-rose-800" : "border-amber-700/30 bg-amber-50 text-amber-800"}`}>
                    {file.status}
                  </span>
                  {file.path}
                </div>
              ))}
            </section>
            <pre className="max-h-[65vh] overflow-auto rounded-xl border border-[#3D3C38] bg-[#191816] py-3 text-xs leading-6 text-zinc-200" aria-label="Unified diff">
              {diff.unifiedDiff.split("\n").map((line, i) => (
                <span
                  key={i}
                  className={`block min-h-6 w-max min-w-full px-4 ${
                    line.startsWith("+")
                      ? "bg-green-500/10 text-green-300"
                      : line.startsWith("-")
                        ? "bg-red-500/10 text-red-300"
                        : line.startsWith("@@")
                          ? "bg-cyan-500/10 text-cyan-300"
                          : ""
                  }`}
                >
                  {line}
                </span>
              ))}
            </pre>
          </div>
        </>
      )}
    </>
  );
}
