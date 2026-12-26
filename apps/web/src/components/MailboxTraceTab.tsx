import { MAX_MAILBOX_HOPS } from "@swarm-it/protocol";
import type { SwarmApiClient } from "../lib/api";
import type { TeamData } from "../lib/useTeam";
import { field, Form } from "./Controls";

function Timestamp({ value }: { value: string }) {
  return <time className="text-xs text-zinc-400" dateTime={value} title={value}>{new Date(value).toLocaleString()}</time>;
}

export function MailboxTraceTab({ api, data }: { api: SwarmApiClient; data: TeamData }) {
  const { team, messages, members, tasks, events, hooks, onMessage } = data;
  if (!team) return null;
  const name = (id?: string | null) => id ? members.find(m => m.id === id)?.name ?? id : "System";
  const options = members.map(m => <option key={m.id} value={m.id}>{m.name}</option>);
  return <>
    <h2>Mailbox &amp; Webhooks</h2>
    <div className="grid gap-5 lg:grid-cols-2">
      <section className="space-y-4">
        <h3>Compose message</h3>
        <Form className="fields sm:grid-cols-2" submit={async data => {
          const hopCount = Number(field(data, "hopCount"));
          if (!Number.isInteger(hopCount) || hopCount < 0 || hopCount > MAX_MAILBOX_HOPS) {
            throw new Error(`Hop count must be between 0 and ${MAX_MAILBOX_HOPS}.`);
          }
          onMessage(await api.sendMailboxMessage(team.id, {
            fromMemberId: field(data, "fromMemberId") || null, toMemberId: field(data, "toMemberId"),
            taskId: field(data, "taskId") || null, content: field(data, "content"), hopCount,
          }));
        }}>
          <label>From<select name="fromMemberId"><option value="">System</option>{options}</select></label>
          <label>To<select name="toMemberId" required>{options}</select></label>
          <label>Task<select name="taskId"><option value="">No task</option>
            {tasks.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
          </select></label>
          <label>Hop count<input name="hopCount" type="number" defaultValue="0" required /></label>
          <label className="col-span-full">Content<textarea name="content" required /></label>
          <button className="primary" disabled={!members.length}>Send Message</button>
        </Form>
        <h3>Mailbox <span className="count">{messages.length}</span></h3>
        {!messages.length && <p className="empty">No messages yet.</p>}
        {messages.map(message => <article key={message.id} className="panel space-y-2">
          <div className="bar">
            <strong>{name(message.fromMemberId)} → {name(message.toMemberId)}</strong>
            <span className="badge text-sky-300">{message.hopCount} / {MAX_MAILBOX_HOPS}</span>
          </div>
          <p className="whitespace-pre-wrap">{message.content}</p>
          <div className="bar text-xs text-zinc-400">
            <code>{message.taskId && `Task ${message.taskId}`}</code><Timestamp value={message.createdAt} />
          </div>
        </article>)}
      </section>
      <section className="panel self-start">
        <h3>Webhook &amp; Lifecycle Events</h3>
        {!hooks.length && !events.length && <p className="empty">Waiting for events…</p>}
        <ol className="timeline">
          {hooks.map((hook, i) => <li key={hook.timestamp + i}>
            <div className="bar"><strong>{hook.kind}</strong><Timestamp value={hook.timestamp} /></div>
            <div className="row">{name(hook.memberId)} <span className="tag">{hook.decision.action}</span> {hook.decision.reason}</div>
          </li>)}
          {events.map(event => <li key={event.id}>
            <div className="bar"><strong>{event.eventKind}</strong><Timestamp value={event.createdAt} /></div>
            <div className="row">{name(event.memberId)} <code>{event.stateBefore} → {event.stateAfter}</code>
              <span className="tag">{event.decisionAction}</span>
              {event.boundaryViolation && <span className="text-rose-300">Boundary violation</span>}
            </div>
          </li>)}
        </ol>
      </section>
    </div>
  </>;
}
