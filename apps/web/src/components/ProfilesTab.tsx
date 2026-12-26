import { useEffect, useState } from "react";
import {
  CapabilityTierSchema, CliTypeSchema, CreateProfileRequestSchema, type AgentProfile, type ProbeReport, type ProfileScorecard,
} from "@swarm-it/protocol";
import type { SwarmApiClient } from "../lib/api";
import { Action, AddButton, errorText, field, Form } from "./Controls";
import { StatusBadge } from "./StatusBadge";

function parseEnv(raw: string) {
  if (raw.startsWith("{")) return JSON.parse(raw);
  return Object.fromEntries(raw.split("\n").filter(line => line.trim()).map(line => {
    const separator = line.indexOf("=");
    const key = line.slice(0, separator).trim();
    if (separator < 1 || !key) throw new Error("Use KEY=value on each environment line or a JSON object.");
    return [key, line.slice(separator + 1)];
  }));
}

type Props = {
  api: SwarmApiClient;
  profiles: AgentProfile[];
  onProfile: (profile: AgentProfile) => void;
  onProbe: (report: ProbeReport) => void;
  onDelete: (id: string) => void;
};

export function ProfilesTab({ api, profiles, onProfile, onProbe, onDelete }: Props) {
  const [editing, setEditing] = useState<AgentProfile | "new">();
  const profile = editing === "new" ? undefined : editing;
  return <>
    <div className="bar">
      <h2>Profiles &amp; Calibration</h2>
      <AddButton label="Create Profile" open={!!editing} toggle={() => setEditing(editing ? undefined : "new")} />
    </div>
    {editing && <Form key={profile?.id ?? "new"} submit={async data => {
      const rawArgs = field(data, "args");
      const request = CreateProfileRequestSchema.parse({
        name: field(data, "name"), cliType: field(data, "cliType"), binaryPath: field(data, "binaryPath"),
        tier: field(data, "tier"), env: parseEnv(field(data, "env")),
        args: rawArgs.startsWith("[") ? JSON.parse(rawArgs) : rawArgs.split(/\s+/).filter(Boolean),
      });
      onProfile(profile ? await api.updateProfile(profile.id, request) : await api.createProfile(request));
      setEditing(undefined);
    }}>
      <label>Profile name<input name="name" required defaultValue={profile?.name} /></label>
      <label>CLI type<select name="cliType" defaultValue={profile?.cliType}>
        {CliTypeSchema.options.map(cli => <option key={cli}>{cli}</option>)}
      </select></label>
      <label>Binary path<input name="binaryPath" required placeholder="/usr/local/bin/codex" defaultValue={profile?.binaryPath} /></label>
      <label>Tier<select name="tier" defaultValue={profile?.tier}>
        {CapabilityTierSchema.options.map(tier => <option key={tier}>{tier}</option>)}
      </select></label>
      <label>Arguments<textarea name="args" placeholder="Space separated or JSON array" defaultValue={profile && JSON.stringify(profile.args)} /></label>
      <label>Environment<textarea name="env" placeholder="KEY=value lines or JSON" defaultValue={profile && JSON.stringify(profile.env, null, 2)} /></label>
      <button className="primary">{profile ? "Save Changes" : "Create Profile"}</button>
    </Form>}
    {!profiles.length && !editing && <div className="panel empty">Create a CLI profile to calibrate your first agent.</div>}
    {profiles.map(p => {
      const report = p.probeDetails;
      return <article key={p.id} className="panel space-y-5">
        <div className="bar">
          <div>
            <h3>{p.name} <StatusBadge value={p.tier} /> <StatusBadge value={p.probeStatus} /></h3>
            <p className="mt-2 font-mono text-xs text-zinc-400">{p.cliType} · {p.binaryPath}</p>
          </div>
          <div className="row">
            <button onClick={() => setEditing(p)}>Edit</button>
            <Action className="danger" onClick={async () => {
              await api.deleteProfile(p.id);
              if (profile?.id === p.id) setEditing(undefined);
              onDelete(p.id);
            }}>Delete</Action>
          </div>
        </div>
        <div className="row">
          <Action onClick={async () => onProbe(await api.runProfileProbe(p.id))}>Run 15s Calibration Probe</Action>
          {(["readOk", "editOk", "hookOk"] as const).map(step => {
            const ok = report?.steps[step];
            return <span key={step} className={`tag ${ok == null ? "text-zinc-400" : ok ? "text-emerald-300" : "text-rose-300"}`}>
              {step} · {ok == null ? "Pending" : ok ? "Pass" : "Fail"}
            </span>;
          })}
        </div>
        {report && <div className="text-sm text-zinc-400">First token {report.firstTokenLatencyMs == null ? "—" : report.firstTokenLatencyMs + " ms"} · Total {report.totalDurationMs} ms
          {report.error && <p className="text-rose-300">{report.error}</p>}
        </div>}
        {p.probeStatus === "TOOL_UNSTABLE" && <div className="warning bar" role="alert">
          <span>Downgrade recommended · Use T3_SCOUT while tools are unstable.</span>
          <Action disabled={p.tier === "T3_SCOUT"} onClick={async () => onProfile(await api.updateProfile(p.id, { tier: "T3_SCOUT" }))}>
            {p.tier === "T3_SCOUT" ? "T3_SCOUT applied" : "Apply T3_SCOUT"}
          </Action>
        </div>}
        <Scorecard api={api} id={p.id} />
      </article>;
    })}
  </>;
}

function Scorecard({ api, id }: { api: SwarmApiClient; id: string }) {
  const [score, setScore] = useState<ProfileScorecard>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api.getProfileScorecard(id).then(data => { if (active) setScore(data); })
      .catch(err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [api, id]);
  return <div className="overflow-x-auto">
    <h4 className="mb-2 font-semibold">Rolling Scorecard</h4>
    {error && <p role="alert">{error}</p>}
    {score && <table>
      <thead><tr><th>Total tasks</th><th>Completed tasks</th><th>First pass</th><th>Boundary violations</th><th>Escalations</th><th>Avg. duration</th></tr></thead>
      <tbody><tr>
        <td>{score.totalTasks}</td><td>{score.completedTasks}</td><td>{Math.round(score.firstPassRate * 1000) / 10}%</td>
        <td>{score.boundaryViolations}</td><td>{score.escalationCount}</td><td>{Math.round(score.avgDurationMs)} ms</td>
      </tr></tbody>
    </table>}
  </div>;
}
