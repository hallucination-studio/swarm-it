import { useEffect, useState } from "react";
import { MergeWorktreeResponseSchema, type MergeWorktreeResponse, type WorktreeDiff } from "@swarm-it/protocol";
import { ApiError, type SwarmApiClient } from "../lib/api";
import type { TeamData } from "../lib/useTeam";
import { Action, errorText, field, Form, Icon } from "./Controls";

export function WorktreeTab({ api, data }: { api: SwarmApiClient; data: TeamData }) {
  const [id, setId] = useState("");
  const member = data.members.find(m => m.id === id) ?? data.members.find(m => m.worktreePath) ?? data.members[0];
  return <>
    <div className="bar">
      <h2>Worktree Diff &amp; Merge</h2>
      {member && <label className="row">Member
        <select value={member.id} onChange={e => setId(e.target.value)}>
          {data.members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
      </label>}
    </div>
    {member ? <DiffViewer key={member.id} api={api} id={member.id} /> : <p className="panel empty">No members to inspect.</p>}
  </>;
}

function DiffViewer({ api, id }: { api: SwarmApiClient; id: string }) {
  const [diff, setDiff] = useState<WorktreeDiff>();
  const [result, setResult] = useState<MergeWorktreeResponse>();
  const [error, setError] = useState("");
  const [cleaned, setCleaned] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (cleaned) return;
    let active = true;
    setError("");
    api.getWorktreeDiff(id).then(data => { if (active) setDiff(data); })
      .catch(err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [api, id, revision, cleaned]);

  if (cleaned) return <p role="status" className="panel empty">Worktree cleaned up.</p>;
  return <>
    {error && <div className="warning row" role="alert">{error}<button onClick={() => setRevision(n => n + 1)}>Retry</button></div>}
    {diff && <>
      <section className="panel space-y-4">
        <div className="bar">
          <h3><Icon name="branch" />{diff.branchName} → {diff.baseBranch}
            <span className="tag">{diff.aheadCommits} commits ahead</span>
          </h3>
          <button onClick={() => setRevision(n => n + 1)}>Refresh diff</button>
        </div>
        <div className="bar">
          <Form className="row" submit={async data => {
            setResult(undefined);
            try {
              const response = await api.mergeWorktree(id, { commitMessage: field(data, "commitMessage") || undefined });
              setResult(response);
              if (response.merged) setRevision(n => n + 1);
            } catch (err) {
              if (!(err instanceof ApiError)) throw err;
              const conflict = MergeWorktreeResponseSchema.partial().safeParse(err.body);
              if (!conflict.success || !conflict.data.conflictFiles?.length) throw err;
              setResult({ ...conflict.data, merged: false, message: err.message });
            }
          }}>
            <input aria-label="Commit message" placeholder="Commit message (optional)" name="commitMessage" />
            <button className="primary">Merge to Base Branch</button>
          </Form>
          <Action className="danger" onClick={async () => {
            await api.cleanupWorktree(id);
            setCleaned(true);
          }}>Cleanup Worktree</Action>
        </div>
        {result && (result.merged
          ? <p role="status" className="text-teal-300">Merged to {result.baseBranch ?? diff.baseBranch} · <code>{result.commitSha}</code> {result.message}</p>
          : <div className="warning" role="alert"><strong>Merge conflict</strong> {result.message}
              <ul>{result.conflictFiles?.map(file => <li key={file}><code>{file}</code></li>)}</ul>
            </div>)}
      </section>
      <div className="grid gap-4 lg:grid-cols-[17rem_minmax(0,1fr)]">
        <section className="panel space-y-3">
          <h3>Changed files <span className="count">{diff.files.length}</span></h3>
          {diff.files.map(file => <div className="row font-mono text-xs" key={file.path}>
            <span className={`badge ${file.status === "A" ? "text-green-300" : file.status === "D" ? "text-red-300" : "text-amber-300"}`}>{file.status}</span>
            {file.path}
          </div>)}
        </section>
        <pre className="max-h-[65vh] overflow-auto rounded-xl border border-zinc-800 bg-[#101013] py-3 text-xs leading-6" aria-label="Unified diff">
          {diff.unifiedDiff.split("\n").map((line, i) =>
            <span key={i} className={`block min-h-6 w-max min-w-full px-4 ${line.startsWith("+") ? "bg-green-500/10 text-green-300" : line.startsWith("-") ? "bg-red-500/10 text-red-300" : line.startsWith("@@") ? "bg-cyan-500/10 text-cyan-300" : ""}`}>{line}</span>)}
        </pre>
      </div>
    </>}
  </>;
}
