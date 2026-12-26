import { useEffect, useRef, useState } from "react";
import type { LifecycleEventRecord, MailboxMessage, Task, Team, TeamMember, WsEventEnvelope } from "@swarm-it/protocol";
import type { SwarmApiClient } from "./api";
import type { SwarmWsClient } from "./ws";

export function upsert<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some(x => x.id === item.id)
    ? items.map(x => x.id === item.id ? item : x)
    : [...items, item];
}

type Escalation = Extract<WsEventEnvelope, { type: "member.escalated" }>;
type Webhook = Extract<WsEventEnvelope, { type: "webhook.received" }>;

export function useTeam(api: SwarmApiClient, ws: SwarmWsClient, selected: Team | undefined, revision: number) {
  const id = selected?.id;
  const [detail, setDetail] = useState<Team>();
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [messages, setMessages] = useState<MailboxMessage[]>([]);
  const [events, setEvents] = useState<LifecycleEventRecord[]>([]);
  const [hooks, setHooks] = useState<Webhook[]>([]);
  const [escalations, setEscalations] = useState<Record<string, Escalation>>({});
  const [errors, setErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(Boolean(id));
  const [reload, setReload] = useState(0);
  const pending = useRef<Array<() => void> | null>(null);
  const pendingMail = useRef<MailboxMessage[] | null>(null);

  // A snapshot may arrive after a user action or WebSocket event. Apply the
  // change immediately and replay it over the snapshot when it arrives.
  function apply(change: () => void) {
    pending.current?.push(change);
    change();
  }

  function onMember(member: TeamMember) {
    apply(() => {
      setMembers(items => upsert(items, member));
      if (member.lifecycleState !== "ESCALATED") {
        setEscalations(({ [member.id]: _, ...rest }) => rest);
      }
    });
  }
  function onTask(task: Task) {
    apply(() => setTasks(items => upsert(items, task)));
  }
  function onMessage(message: MailboxMessage) {
    pendingMail.current?.push(message);
    setMessages(items => upsert(items, message));
  }

  useEffect(() => {
    if (!id) return;
    const stop = ws.listen(event => {
      if (event.type === "probe.updated" || event.type === "member.pty_data") return;
      if ((event.type === "team.updated" ? event.team.id : event.teamId) !== id) return;
      switch (event.type) {
        case "member.state_changed": onMember({ ...event.member, lifecycleState: event.nextState }); break;
        case "task.updated": onTask(event.task); break;
        case "team.updated": apply(() => setDetail(event.team)); break;
        case "member.escalated":
          apply(() => setEscalations(items => ({ ...items, [event.memberId]: event })));
          break;
        case "webhook.received": setHooks(items => [event, ...items].slice(0, 250)); break;
        case "mailbox.message": onMessage(event.message); break;
      }
    });
    ws.subscribe(id);
    return () => {
      stop();
      ws.unsubscribe(id);
    };
  }, [ws, id]);

  useEffect(() => {
    if (!id) return;
    let active = true;
    setErrors([]);
    setLoading(true);
    const fail = (err: unknown) => {
      if (active) setErrors(list => [...list, String(err)]);
    };

    pending.current = [];
    pendingMail.current = [];
    api.getTeamDetail(id).then(result => {
      if (!active) return;
      setDetail(result.team);
      setMembers(result.members);
      setTasks(result.tasks);
      setEscalations({});
      pending.current?.forEach(change => change());
    }).catch(fail).finally(() => {
      if (!active) return;
      pending.current = null;
      setLoading(false);
    });
    api.listMailbox(id).then(items => {
      if (active) setMessages((pendingMail.current ?? []).reduce(upsert<MailboxMessage>, items));
    }).catch(fail).finally(() => { if (active) pendingMail.current = null; });
    api.listLifecycleEvents(id).then(items => {
      if (active) setEvents([...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    }).catch(fail);
    return () => { active = false; };
  }, [api, id, revision, reload]);

  return { team: detail ?? selected, members, tasks, messages, events, hooks, escalations,
    loading, errors, refresh: () => setReload(n => n + 1), onMember, onTask, onMessage };
}

export type TeamData = ReturnType<typeof useTeam>;
