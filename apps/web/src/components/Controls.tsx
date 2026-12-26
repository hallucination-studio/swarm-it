import { useState, type ReactNode } from "react";
import type { TeamMember } from "@swarm-it/protocol";
import type { SwarmApiClient } from "../lib/api";

const icons = {
  dag: "M4 3h6v6H4z M14 15h6v6h-6z M4 15h6v6H4z M7 9v6 M7 12h10v3",
  terminal: "M3 4h18v16H3z M7 9l3 3-3 3 M13 15h4",
  profiles: "M4 7h8m4 0h4M4 17h3m4 0h9 M16 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M11 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  branch: "M6 7v10 M6 15q12 0 12-8 M8 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M20 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M8 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  mail: "M3 5h18v14H3z M3 6l9 7 9-7",
  plus: "M5 12h14M12 5v14",
  users: "M3 20v-2a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v2 M12 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M16 4a3 3 0 0 1 0 6 M17 13q4 1 4 7",
};

export function Icon({ name }: { name: keyof typeof icons }) {
  return <svg aria-hidden width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={icons[name]} /></svg>;
}

export function AddButton({ label, open, toggle }: { label: string; open: boolean; toggle: () => void }) {
  return <button className="primary" aria-expanded={open} onClick={toggle}>
    {open ? "Cancel" : <><Icon name="plus" />{label}</>}
  </button>;
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  return { busy, run, error: error && <span role="alert" className="text-sm text-rose-300">{error}</span> };
}

export function Action({ children, onClick, className, disabled }: {
  children: ReactNode; onClick: () => Promise<unknown>; className?: string; disabled?: boolean;
}) {
  const { busy, run, error } = useAction();
  return <>
    <button type="button" className={className} disabled={busy || disabled} onClick={() => run(onClick)}>
      {busy ? "Working…" : children}
    </button>
    {error}
  </>;
}

export const field = (data: FormData, key: string) => String(data.get(key) ?? "").trim();

export function Form({ children, submit, className = "fields", reset = true }: {
  children: ReactNode; submit: (data: FormData) => Promise<void>; className?: string; reset?: boolean;
}) {
  const { busy, run, error } = useAction();
  return <form onSubmit={event => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void run(async () => {
      await submit(data);
      if (reset) form.reset();
    });
  }}>
    <fieldset disabled={busy} className={className}>{children}</fieldset>
    {error}
  </form>;
}

export type MemberControls = {
  api: SwarmApiClient;
  onMember: (member: TeamMember) => void;
};

export function MemberActions({ api, member, onMember, terminal = false }: MemberControls & {
  member: TeamMember; terminal?: boolean;
}) {
  const wake = !terminal || member.lifecycleState === "IDLE";
  return <div className="row">
    <Action onClick={async () => onMember(await api.startMember(member.id))}>Start</Action>
    <Form className="flex gap-1.5" submit={async data => {
      const message = field(data, "prompt");
      if (wake) onMember(await api.wakeMember(member.id, { message }));
      else await api.sendMemberInput(member.id, { data: message + "\r" });
    }}>
      <input required aria-label={`Prompt for ${member.name}`} name="prompt" placeholder="Enter prompt…" className="w-40" />
      <button>{wake ? "Wake" : "Send"}</button>
    </Form>
    <Action className="danger" onClick={async () => onMember(await api.killMember(member.id))}>Kill</Action>
  </div>;
}
