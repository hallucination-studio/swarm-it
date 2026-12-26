import { useState } from "react";
import {
  MemberRoleSchema, TaskStatusSchema, type AgentProfile, type Task, type Team, type TeamMember,
} from "@swarm-it/protocol";
import type { SwarmApiClient } from "../lib/api";
import type { TeamData } from "../lib/useTeam";
import { Action, AddButton, field, Form, Icon, MemberActions } from "./Controls";
import { StatusBadge } from "./StatusBadge";

export function taskWaves(tasks: Task[]) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  function depth(id: string): number {
    const task = byId.get(id);
    if (!task || visiting.has(id)) return Infinity;
    const known = depths.get(id);
    if (known !== undefined) return known;
    visiting.add(id);
    const value = task.dependsOn.length ? Math.max(...task.dependsOn.map(depth)) + 1 : 0;
    visiting.delete(id);
    depths.set(id, value);
    return value;
  }
  const waves = new Map<number, Task[]>();
  for (const task of tasks) {
    const wave = depth(task.id);
    if (!waves.has(wave)) waves.set(wave, []);
    waves.get(wave)!.push(task);
  }
  return [...waves].sort(([a], [b]) => a - b);
}

type Props = {
  api: SwarmApiClient;
  data: TeamData;
  profiles: AgentProfile[];
  onTeam: (team: Team) => void;
};

export function TeamDagTab({ api, data, profiles, onTeam }: Props) {
  const { team, members, tasks, loading, onMember, onTask, escalations } = data;
  const [form, setForm] = useState("");
  const toggle = (key: string) => () => setForm(form === key ? "" : key);
  const waves = taskWaves(tasks);
  const alerts = new Set([
    ...members.filter(m => m.lifecycleState === "ESCALATED").map(m => m.id),
    ...Object.keys(escalations),
  ]);

  return <>
    <div className="bar">
      <div className="min-w-0">
        <h2>{team?.name ?? "Teams"}</h2>
        {team && <div className="row mt-1 font-mono text-xs text-zinc-400">
          <span className="break-all">{team.repoPath}</span><Icon name="branch" />{team.baseBranch}
        </div>}
      </div>
      <AddButton label="Create Team" open={form === "team"} toggle={toggle("team")} />
    </div>
    {form === "team" && <Form submit={async data => {
      onTeam(await api.createTeam({ name: field(data, "name"), repoPath: field(data, "repoPath"), baseBranch: field(data, "baseBranch") || undefined }));
      setForm("");
    }}>
      <label>Team name<input name="name" required /></label>
      <label>Repository path<input name="repoPath" placeholder="/path/to/repo" required /></label>
      <label>Base branch<input name="baseBranch" defaultValue="main" /></label>
      <button className="primary">Create Team</button>
    </Form>}
    {!team && !form && <div className="panel empty">Create a team to connect a repository and plan your first tasks.</div>}
    {team && <>
      {[...alerts].map(id => {
        const event = escalations[id];
        const m = members.find(m => m.id === id);
        return <div key={id} className="warning bar" role="alert">
          <div><strong>{m?.name ?? id} escalated</strong> · {event?.strikeCount ?? m?.strikeCount} strikes
            <p>{event?.reason ?? m?.lastError ?? "Lead intervention required."}</p>
          </div>
          <Action onClick={async () => {
            const result = await api.handoffMember(id, { taskId: event?.taskId ?? undefined });
            onMember(result.escalatedMember);
            onMember(result.leadMember);
            if (result.task) onTask(result.task);
          }}>Handoff to T1 Lead</Action>
        </div>;
      })}
      <section className="panel">
        <div className="bar">
          <h3><Icon name="users" />Members <span className="count">{members.length}</span></h3>
          <AddButton label="Add Member" open={form === "member"} toggle={toggle("member")} />
        </div>
        {form === "member" && <Form submit={async data => {
          onMember(await api.createMember(team.id, {
            profileId: field(data, "profileId"), name: field(data, "name"), role: MemberRoleSchema.parse(field(data, "role")),
          }));
          setForm("");
        }}>
          <label>Profile<select name="profileId" required>
            {!profiles.length && <option value="">Create a profile first</option>}
            {profiles.map(p => <option key={p.id} value={p.id}>{p.name} · {p.tier}</option>)}
          </select></label>
          <label>Member name<input name="name" required /></label>
          <label>Role<select name="role">{MemberRoleSchema.options.map(role => <option key={role}>{role}</option>)}</select></label>
          <button className="primary" disabled={!profiles.length}>Add Member</button>
        </Form>}
        {!members.length && <p className="empty">{loading ? "Loading team…" : "Add members from your agent profiles."}</p>}
        {members.map(member => {
          const profile = profiles.find(p => p.id === member.profileId);
          return <div key={member.id} className="roster">
            <div className="row">
              <span className="avatar">{member.name.slice(0, 2).toUpperCase()}</span>
              <div><strong>{member.name}</strong><div className="caption">{member.role}</div></div>
            </div>
            <div className="row">{profile && <StatusBadge value={profile.tier} />}<StatusBadge value={member.lifecycleState} /></div>
            <div className="text-xs text-zinc-400">{member.strikeCount} strikes · {member.continuationCount}/{member.maxContinuationTurns} turns</div>
            <MemberActions {...{ api, member, onMember }} />
          </div>;
        })}
      </section>
      <section className="space-y-4">
        <div className="bar">
          <h3><Icon name="dag" />Task DAG <span className="count">{tasks.length}</span></h3>
          <AddButton label="Create Task" open={form === "task"} toggle={toggle("task")} />
        </div>
        {form === "task" && <Form submit={async data => {
          onTask(await api.createTask(team.id, {
            title: field(data, "title"), specMarkdown: field(data, "specMarkdown"),
            allowedPaths: field(data, "allowedPaths").split(/[,\n]/).map(s => s.trim()).filter(Boolean),
            verifyCommand: field(data, "verifyCommand") || null, dependsOn: data.getAll("dependsOn").map(String),
          }));
          setForm("");
        }}>
          <label>Title<input name="title" required /></label>
          <label>Specification (Markdown)<textarea name="specMarkdown" /></label>
          <label>Allowed paths<textarea name="allowedPaths" placeholder="Comma or newline separated" /></label>
          <label>Verify command<input name="verifyCommand" placeholder="pnpm test" /></label>
          {tasks.length > 0 && <fieldset className="row col-span-full"><legend>Depends on</legend>
            {tasks.map(task => <label key={task.id}><input type="checkbox" name="dependsOn" value={task.id} />{task.title}</label>)}
          </fieldset>}
          <button className="primary">Create Task</button>
        </Form>}
        <div className="board">
          {!waves.length && <p className="empty w-full">{loading ? "Loading tasks…" : "Create a task to start Wave 0."}</p>}
          {waves.map(([depth, items]) => <section key={depth} className="w-80 max-w-full shrink-0 space-y-3">
            <h4 className="row font-semibold">{Number.isFinite(depth) ? `Wave ${depth}` : "Unresolved dependencies"} <span className="count">{items.length}</span></h4>
            {items.map(task => <TaskCard key={task.id} {...{ api, task, members, tasks, onTask }} />)}
          </section>)}
        </div>
      </section>
    </>}
  </>;
}

function TaskCard({ task, api, tasks, members, onTask }: {
  task: Task; api: SwarmApiClient; tasks: Task[]; members: TeamMember[]; onTask: TeamData["onTask"];
}) {
  return <article className="panel space-y-3">
    <StatusBadge value={task.status} />
    <h4 className="font-semibold">{task.title}</h4>
    {task.specMarkdown && <p className="whitespace-pre-wrap text-sm text-zinc-400">{task.specMarkdown}</p>}
    {task.dependsOn.length > 0 && <div className="row text-xs text-zinc-400">Depends on
      {task.dependsOn.map(id => <span className="tag" key={id}>{tasks.find(t => t.id === id)?.title ?? id}</span>)}
    </div>}
    <div className="space-y-1 text-xs">
      <div className="caption">Allowed paths</div>
      <code>{task.allowedPaths.join(", ") || "—"}</code>
      <div className="caption mt-2">Verify command</div>
      <code>{task.verifyCommand || "—"}</code>
    </div>
    <Form className="flex gap-2" reset={false} submit={async data => {
      onTask(await api.assignTask(task.id, { memberId: field(data, "memberId") }));
    }}>
      <select key={task.assigneeMemberId} aria-label={`Assignee for ${task.title}`} className="min-w-0 flex-1" name="memberId" defaultValue={task.assigneeMemberId ?? ""} required>
        <option value="">Unassigned</option>
        {members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
      </select>
      <button disabled={!members.length}>Assign</button>
    </Form>
    <Form className="flex gap-2" reset={false} submit={async data => {
      onTask(await api.updateTask(task.id, { status: TaskStatusSchema.parse(field(data, "status")) }));
    }}>
      <select key={task.status} aria-label={`Status for ${task.title}`} className="min-w-0 flex-1" name="status" defaultValue={task.status}>
        {TaskStatusSchema.options.map(status => <option key={status} value={status}>
          {status[0] + status.slice(1).toLowerCase().replaceAll("_", " ")}
        </option>)}
      </select>
      <button>Set status</button>
    </Form>
  </article>;
}
