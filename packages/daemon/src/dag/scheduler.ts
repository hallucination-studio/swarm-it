import type { Task } from "@swarm-it/protocol";
import type { SwarmDatabase } from "../db/index.js";

type DependencyNode = Pick<Task, "id" | "dependsOn">;

export function detectCycle(tasks: readonly DependencyNode[]): boolean {
  const graph = new Map(tasks.map(task => [task.id, task.dependsOn]));
  const colors = new Map<string, "visiting" | "done">();

  function visit(id: string): boolean {
    const color = colors.get(id);
    if (color) return color === "visiting";
    colors.set(id, "visiting");
    if (graph.get(id)?.some(visit)) return true;
    colors.set(id, "done");
    return false;
  }

  return tasks.some(task => visit(task.id));
}

export class DagScheduler {
  constructor(private readonly db: SwarmDatabase) {}

  detectCycle = detectCycle;

  /** By default, return only tasks transitioned to READY by this call. */
  resolveReadyTasks(teamId: string, options?: { includeAlreadyReady?: boolean }): Task[] {
    return this.db.transaction(() => {
      const tasks = this.db.listTasks(teamId);
      const done = new Set(tasks.filter(task => task.status === "DONE").map(task => task.id));
      const ready: Task[] = [];
      for (const task of tasks) {
        if (task.status === "PENDING" && task.dependsOn.every(id => done.has(id))) {
          ready.push(this.db.updateTask(task.id, { status: "READY" }));
        } else if (options?.includeAlreadyReady && task.status === "READY") {
          ready.push(task);
        }
      }
      return ready;
    });
  }

  assignTask(taskId: string, memberId: string): Task {
    return this.db.transaction(() => {
      const task = this.db.getTask(taskId);
      const member = this.db.getMember(memberId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      if (!member) throw new Error(`Unknown member: ${memberId}`);
      if (task.teamId !== member.teamId) throw new Error("Task and member must belong to the same team");
      if (task.status !== "PENDING" && task.status !== "READY") {
        throw new Error(`Cannot assign a task in state ${task.status}`);
      }
      const profile = this.db.getProfile(member.profileId);
      if (!profile) throw new Error(`Unknown profile: ${member.profileId}`);
      const scout = member.role === "SCOUT" || profile.tier === "T3_SCOUT";
      if (scout && (task.allowedPaths.length || task.verifyCommand?.trim())) {
        throw new Error("Scouts cannot be assigned write tasks");
      }
      this.db.updateMember(memberId, { strikeCount: 0 });
      return this.db.updateTask(taskId, { assigneeMemberId: memberId, status: "IN_PROGRESS" });
    });
  }
}
