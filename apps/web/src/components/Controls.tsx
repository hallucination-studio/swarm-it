import { useState, type ReactNode } from "react";
import type { RunMember } from "@swarm-it/protocol";
import type { SwarmApiClient } from "../lib/api";

const icons = {
  overview: "M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z",
  activity: "M4 6h16 M4 12h16 M4 18h10",
  terminal: "M3 4h18v16H3z M7 9l3 3-3 3 M13 15h4",
  branch: "M6 7v10 M6 15q12 0 12-8 M8 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M20 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M8 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  plus: "M5 12h14M12 5v14",
  users: "M3 20v-2a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v2 M12 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M16 4a3 3 0 0 1 0 6 M17 13q4 1 4 7",
  play: "M6 4l14 8-14 8z",
  chat: "M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z",
  spark: "M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8z",
};

export function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg aria-hidden width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d={icons[name]} />
    </svg>
  );
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function formatTokens(count: number) {
  return Math.max(0, Math.round(count)).toLocaleString("en-US");
}

export function formatCompactTokens(count: number) {
  const n = Math.max(0, Math.round(count));
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatDuration(ms?: number | null) {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${secs}s`;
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
  return { busy, run, error: error && <span role="alert" className="text-xs text-[#9E2E1F]">{error}</span> };
}

export function Action({ children, onClick, className, disabled }: {
  children: ReactNode; onClick: () => Promise<unknown>; className?: string; disabled?: boolean;
}) {
  const { busy, run, error } = useAction();
  return (
    <>
      <button type="button" className={className} disabled={busy || disabled} onClick={() => run(onClick)}>
        {busy ? "Working…" : children}
      </button>
      {error}
    </>
  );
}

export const field = (data: FormData, key: string) => String(data.get(key) ?? "").trim();

export function Form({ children, submit, className = "fields", reset = true }: {
  children: ReactNode; submit: (data: FormData) => Promise<void>; className?: string; reset?: boolean;
}) {
  const { busy, run, error } = useAction();
  return (
    <form onSubmit={event => {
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
    </form>
  );
}

export function MemberActions({ api, member, onMember }: {
  api: SwarmApiClient;
  member: RunMember;
  onMember: (member: RunMember) => void;
}) {
  const isTerminal = ["COMPLETED", "FAILED", "CIRCUIT_BROKEN", "TERMINATED"].includes(member.status);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Form className="flex min-w-0 flex-1 items-center gap-2" submit={async data => {
        const message = field(data, "prompt");
        await api.sendMemberInput(member.id, { data: message + "\r" });
      }}>
        <input
          required
          aria-label={`Input for ${member.name}`}
          name="prompt"
          placeholder="Send stdin…"
          className="min-w-0 flex-1"
          disabled={isTerminal}
        />
        <button disabled={isTerminal}>Send</button>
      </Form>
      <Action className="danger" disabled={isTerminal} onClick={async () => onMember(await api.killMember(member.id))}>
        Kill
      </Action>
    </div>
  );
}
