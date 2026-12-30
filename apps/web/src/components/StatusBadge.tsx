import type {
  FrontierNodeKind,
  FrontierNodeStatus,
  MemberRole,
  MemberStatus,
  ProposalStatus,
  RunStatus,
} from "@swarm-it/protocol";

export type Status =
  | RunStatus
  | MemberStatus
  | MemberRole
  | FrontierNodeKind
  | FrontierNodeStatus
  | ProposalStatus;

const styles: Record<string, string> = {
  QUEUED: "border-[#D9A66C]/50 bg-[#FDF7EE] text-[#8D581B]",
  RUNNING: "border-[#C6613F]/40 bg-[#FBF0EC] text-[#B24F2E]",
  AWAITING_HUMAN: "border-[#8B5CF6]/45 bg-[#F5F3FF] text-[#5B21B6]",
  AWAITING_ADJUDICATION: "border-[#8B5CF6]/45 bg-[#F5F3FF] text-[#5B21B6]",
  INTEGRATING: "border-[#2E5A88]/40 bg-[#EEF4FA] text-[#1F4368]",
  READY: "border-[#D9A66C]/50 bg-[#FDF7EE] text-[#8D581B]",
  PENDING: "border-[#D5D0C3] bg-[#F3F1E9] text-[#6E6A61]",
  COMPLETED: "border-[#2D6A4F]/30 bg-[#EDF6F1] text-[#23573F]",
  FAILED: "border-[#B83B2A]/35 bg-[#FDF1EF] text-[#9E2E1F]",
  CIRCUIT_BROKEN: "border-[#B83B2A]/45 bg-[#FDF1EF] text-[#9E2E1F]",
  CANCELLED: "border-[#CFCABE] bg-[#EFECE3] text-[#6E6A61]",
  SUPERSEDED: "border-[#CFCABE] bg-[#EFECE3] text-[#6E6A61]",

  SPAWNING: "border-[#D9A66C]/50 bg-[#FDF7EE] text-[#8D581B]",
  ACTIVE: "border-[#C6613F]/40 bg-[#FBF0EC] text-[#B24F2E]",
  TOOL_ACTIVE: "border-[#9C4A2D]/40 bg-[#F8EAE3] text-[#8B3E22]",
  WAITING: "border-[#C8BFA8] bg-[#F3F1E9] text-[#6E6A61]",
  TERMINATED: "border-[#CFCABE] bg-[#EFECE3] text-[#6E6A61]",

  SUBMITTED: "border-[#D5D0C3] bg-[#F3F1E9] text-[#4A4740]",
  SELECTED: "border-[#2D6A4F]/40 bg-[#EDF6F1] text-[#23573F]",
  REJECTED: "border-[#CFCABE] bg-[#EFECE3] text-[#6E6A61]",

  OR: "border-[#8B5CF6]/45 bg-[#F5F3FF] text-[#5B21B6]",
  AND: "border-[#2E5A88]/45 bg-[#EEF4FA] text-[#1F4368]",
  LEAF: "border-[#2D6A4F]/35 bg-[#EDF6F1] text-[#1F513A]",

  EXPLORER: "border-[#8B5CF6]/35 bg-[#F5F3FF] text-[#5B21B6]",
  JUDGE: "border-[#3D3C38]/25 bg-[#3D3C38] text-[#FAF9F5]",
  ARCHITECT: "border-[#2E5A88]/35 bg-[#EEF4FA] text-[#1F4368]",
  BUILDER: "border-[#C6613F]/30 bg-[#F8EAE3] text-[#9E4527]",
  INTEGRATOR: "border-[#2D6A4F]/35 bg-[#EDF6F1] text-[#1F513A]",
  LEAD: "border-[#3D3C38]/25 bg-[#3D3C38] text-[#FAF9F5]",
  WORKER: "border-[#C6613F]/30 bg-[#F8EAE3] text-[#9E4527]",
  SCOUT: "border-[#6B705C]/30 bg-[#EFF1EB] text-[#494E3C]",
  REVIEWER: "border-[#8C5E3C]/35 bg-[#F6EFE8] text-[#6F482B]",
};

const staticTags = new Set<string>([
  "OR",
  "AND",
  "LEAF",
  "EXPLORER",
  "JUDGE",
  "ARCHITECT",
  "BUILDER",
  "INTEGRATOR",
  "LEAD",
  "WORKER",
  "SCOUT",
  "REVIEWER",
]);

export function StatusBadge({ value }: { value: Status }) {
  return (
    <span className={`badge ${styles[value] ?? "border-[#DFDBD0] bg-[#EFECE3] text-[#4A4740]"}`}>
      {!staticTags.has(value) && <i className="light" />}
      {value}
    </span>
  );
}
