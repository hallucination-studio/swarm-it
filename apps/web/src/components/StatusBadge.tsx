import type { CapabilityTier, LifecycleState, ProbeStatus, TaskStatus } from "@swarm-it/protocol";

type Status = CapabilityTier | LifecycleState | ProbeStatus | TaskStatus;
const colors: Record<Status, string> = {
  READY: "text-emerald-300", VERIFIED: "text-emerald-300", DONE: "text-emerald-300",
  WORKING: "text-sky-300", IN_PROGRESS: "text-sky-300", T2_BUILDER: "text-sky-300",
  TOOL_ACTIVE: "text-teal-300", T3_SCOUT: "text-teal-300",
  T1_LEAD: "text-violet-300", VERIFYING: "text-violet-300", VERIFYING_STOP: "text-violet-300",
  IDLE: "text-amber-200", TOOL_UNSTABLE: "text-amber-300", SPAWNING: "text-amber-300",
  ESCALATED: "text-rose-300", FAILED: "text-rose-300", CRASHED: "text-rose-300", HOOK_BROKEN: "text-rose-300",
  TERMINATED: "text-zinc-400", PENDING: "text-zinc-300", UNPROBED: "text-zinc-400",
};

export function StatusBadge({ value }: { value: Status }) {
  return <span className={`badge ${colors[value]}`}>
    {!/^T[123]_/.test(value) && <i className="light" />}
    {value}
  </span>;
}
