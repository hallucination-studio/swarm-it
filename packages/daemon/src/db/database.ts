import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import {
  AgentProfileSchema, CreateMemberRequestSchema, CreateProfileRequestSchema,
  CreateTaskRequestSchema, CreateTeamRequestSchema, DEFAULT_MAX_CONTINUATION_TURNS,
  LifecycleEventRecordSchema, MailboxMessageSchema, ProfileScorecardSchema,
  SendMailboxMessageRequestSchema, TaskSchema, TeamMemberSchema, TeamSchema,
  UpdateProfileRequestSchema, UpdateTaskRequestSchema,
  type AgentProfile, type CreateMemberRequest, type CreateProfileRequest,
  type CreateTaskRequest, type CreateTeamRequest, type LifecycleEventRecord,
  type MailboxMessage, type ProfileScorecard, type SendMailboxMessageRequest,
  type Task, type Team, type TeamMember, type UpdateTaskRequest,
} from "@swarm-it/protocol";
import { schema } from "./schema.js";

type Row = Record<string, SQLOutputValue>;
type Entity = { id: string; createdAt: string };
type Patch<T> = Partial<Omit<T, "id" | "teamId" | "createdAt" | "updatedAt">>;
type EventInput = Omit<LifecycleEventRecord, "id" | "createdAt" | "boundaryViolation"> & {
  boundaryViolation?: boolean;
};

const now = () => new Date().toISOString();
const jsonFields = new Set(["args", "env", "probeDetails", "allowedPaths", "dependsOn"]);

function encode(value: unknown): SQLInputValue {
  if (value == null) return null;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string" || typeof value === "number") return value;
  return JSON.stringify(value);
}

function decode(row: Row) {
  const record: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const field = key.replace(/_json$/, "").replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    if (key.endsWith("_json") && typeof value === "string") record[field] = JSON.parse(value);
    else if (key === "boundary_violation") record[field] = Boolean(value);
    else record[field] = value;
  }
  return record;
}

// Only protocol-parsed keys become SQL identifiers. SQLite-only fields (first_pass)
// are intentionally absent from entity updates.
class Table<T extends Entity> {
  constructor(
    private db: DatabaseSync,
    private name: string,
    private schema: { parse(input: unknown): T },
  ) {}

  private parse(row: Row): T {
    return this.schema.parse(decode(row));
  }

  get(id: string): T | null {
    const row = this.db.prepare(`SELECT * FROM ${this.name} WHERE id = ?`).get(id);
    return row ? this.parse(row) : null;
  }

  list(where = "1", ...args: string[]): T[] {
    return this.db.prepare(`SELECT * FROM ${this.name} WHERE ${where} ORDER BY rowid`)
      .all(...args).map(row => this.parse(row));
  }

  insert(input: Omit<T, "id" | "createdAt" | "updatedAt">): T {
    const timestamp = now();
    return this.save({ ...input, id: randomUUID(), createdAt: timestamp, updatedAt: timestamp });
  }

  update(id: string, patch: Patch<T>): T {
    const current = this.get(id);
    if (!current) throw new Error(`Unknown ${this.name} id: ${id}`);
    const next = { ...current, ...patch, id, createdAt: current.createdAt, updatedAt: now() };
    if ("teamId" in current) Object.assign(next, { teamId: current.teamId });
    return this.save(next, id);
  }

  private save(input: unknown, id?: string): T {
    const entity = this.schema.parse(input);
    const columns = Object.keys(entity).map(key =>
      key.replace(/[A-Z]/g, c => "_" + c.toLowerCase()) + (jsonFields.has(key) ? "_json" : ""));
    const values = Object.values(entity).map(encode);
    const sql = id === undefined
      ? `INSERT INTO ${this.name} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
      : `UPDATE ${this.name} SET ${columns.map(c => c + " = ?").join(", ")} WHERE id = ?`;
    if (id !== undefined) values.push(id);
    return this.parse(this.db.prepare(sql + " RETURNING *").get(...values)!);
  }

  delete(id: string): boolean {
    return this.db.prepare(`DELETE FROM ${this.name} WHERE id = ?`).run(id).changes !== 0;
  }
}

export class SwarmDatabase {
  readonly db: DatabaseSync;
  private profiles: Table<AgentProfile>;
  private teams: Table<Team>;
  private members: Table<TeamMember>;
  private tasks: Table<Task>;
  private messages: Table<MailboxMessage>;
  private events: Table<LifecycleEventRecord>;

  constructor(dbPath = ":memory:") {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.db.exec(schema);
    this.profiles = new Table(this.db, "agent_profiles", AgentProfileSchema);
    this.teams = new Table(this.db, "teams", TeamSchema);
    this.members = new Table(this.db, "team_members", TeamMemberSchema);
    this.tasks = new Table(this.db, "tasks", TaskSchema);
    this.messages = new Table(this.db, "mailbox_messages", MailboxMessageSchema);
    this.events = new Table(this.db, "lifecycle_events", LifecycleEventRecordSchema);
  }

  close(): void { this.db.close(); }

  transaction<T>(operation: () => T): T {
    this.db.exec("SAVEPOINT swarm_operation");
    try {
      const result = operation();
      this.db.exec("RELEASE swarm_operation");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK TO swarm_operation; RELEASE swarm_operation");
      throw error;
    }
  }

  createProfile(input: CreateProfileRequest): AgentProfile {
    const data = CreateProfileRequestSchema.parse(input);
    return this.profiles.insert({
      ...data, args: data.args ?? [], env: data.env ?? {}, probeStatus: "UNPROBED", passRate: 0,
    });
  }

  getProfile(id: string) { return this.profiles.get(id); }
  listProfiles() { return this.profiles.list(); }
  updateProfile(id: string, patch: Patch<AgentProfile>) {
    UpdateProfileRequestSchema.parse(patch);
    return this.profiles.update(id, patch);
  }
  deleteProfile(id: string) { return this.profiles.delete(id); }

  createTeam(input: CreateTeamRequest): Team {
    const data = CreateTeamRequestSchema.parse(input);
    return this.teams.insert({ ...data, baseBranch: data.baseBranch ?? "main", status: "CREATED" });
  }

  getTeam(id: string) { return this.teams.get(id); }
  listTeams() { return this.teams.list(); }
  updateTeam(id: string, patch: Patch<Team>) {
    if (patch.leadMemberId != null) this.requireMember(id, patch.leadMemberId);
    return this.teams.update(id, patch);
  }
  deleteTeam(id: string) { return this.teams.delete(id); }

  createMember(teamId: string, input: CreateMemberRequest): TeamMember {
    const data = CreateMemberRequestSchema.parse(input);
    return this.members.insert({
      ...data, teamId, lifecycleState: "SPAWNING",
      maxContinuationTurns: data.maxContinuationTurns ?? DEFAULT_MAX_CONTINUATION_TURNS,
      strikeCount: 0, continuationCount: 0, toolErrorCount: 0,
    });
  }

  getMember(id: string) { return this.members.get(id); }
  listMembers(teamId: string) { return this.members.list("team_id = ?", teamId); }
  updateMember(id: string, patch: Patch<TeamMember>) { return this.members.update(id, patch); }
  deleteMember(id: string) { return this.members.delete(id); }

  private requireMember(teamId: string, id: string) {
    const member = this.getMember(id);
    if (member?.teamId !== teamId) throw new Error(`Member ${id} does not belong to team ${teamId}`);
    return member;
  }

  createTask(teamId: string, input: CreateTaskRequest): Task {
    const data = CreateTaskRequestSchema.parse(input);
    if (data.assigneeMemberId != null) this.requireMember(teamId, data.assigneeMemberId);
    return this.tasks.insert({
      ...data, teamId, allowedPaths: data.allowedPaths ?? [], dependsOn: data.dependsOn ?? [],
      status: "PENDING",
    });
  }

  getTask(id: string) { return this.tasks.get(id); }
  listTasks(teamId: string) { return this.tasks.list("team_id = ?", teamId); }
  deleteTask(id: string) { return this.tasks.delete(id); }

  updateTask(id: string, input: UpdateTaskRequest): Task {
    const patch = UpdateTaskRequestSchema.parse(input);
    return this.transaction(() => {
      const task = this.tasks.update(id, patch);
      if (task.assigneeMemberId != null) {
        const member = this.requireMember(task.teamId, task.assigneeMemberId);
        if (patch.status === "DONE" && member.strikeCount > 0) this.markTaskStrike(id);
      }
      return task;
    });
  }

  markTaskStrike(taskId: string): void {
    this.db.prepare("UPDATE tasks SET first_pass = 0 WHERE id = ?").run(taskId);
  }

  createMailboxMessage(teamId: string, input: SendMailboxMessageRequest): MailboxMessage {
    const data = SendMailboxMessageRequestSchema.parse(input);
    this.requireMember(teamId, data.toMemberId);
    if (data.fromMemberId != null) this.requireMember(teamId, data.fromMemberId);
    if (data.taskId != null && this.getTask(data.taskId)?.teamId !== teamId) {
      throw new Error("Mailbox task does not belong to team");
    }
    return this.messages.insert({ ...data, teamId, hopCount: data.hopCount ?? 0 });
  }

  listMailboxMessages(teamId: string, toMemberId?: string) {
    return toMemberId === undefined
      ? this.messages.list("team_id = ?", teamId)
      : this.messages.list("team_id = ? AND to_member_id = ?", teamId, toMemberId);
  }

  markMailboxMessageDelivered(id: string) {
    return this.messages.update(id, { deliveredAt: now() });
  }

  recordLifecycleEvent(input: EventInput): LifecycleEventRecord {
    return this.transaction(() => {
      this.requireMember(input.teamId, input.memberId);
      const event = this.events.insert({ ...input, boundaryViolation: input.boundaryViolation ?? false });
      if (event.stateAfter === "ESCALATED" ||
          (event.eventKind === "stop" && ["block", "continue"].includes(event.decisionAction))) {
        this.db.prepare(`UPDATE tasks SET first_pass = 0
          WHERE team_id = ? AND assignee_member_id = ? AND status IN ('IN_PROGRESS','VERIFYING','ESCALATED')`)
          .run(event.teamId, event.memberId);
      }
      return event;
    });
  }

  listLifecycleEvents(teamId: string, memberId?: string) {
    return memberId === undefined
      ? this.events.list("team_id = ?", teamId)
      : this.events.list("team_id = ? AND member_id = ?", teamId, memberId);
  }

  // Escalations count recorded transitions, never a second count from task status.
  getProfileScorecard(profileId: string): ProfileScorecard {
    const tasks = this.db.prepare(`
      SELECT COUNT(*) AS totalTasks,
             COUNT(*) FILTER (WHERE status = 'DONE') AS completedTasks,
             COUNT(*) FILTER (WHERE status = 'DONE' AND first_pass = 1) AS firstPassCount
      FROM tasks JOIN team_members m ON m.id = assignee_member_id WHERE m.profile_id = ?
    `).get(profileId)!;
    const events = this.db.prepare(`
      SELECT COUNT(*) FILTER (WHERE boundary_violation = 1) AS boundaryViolations,
             COUNT(*) FILTER (WHERE state_after = 'ESCALATED') AS escalationCount,
             COALESCE(AVG(duration_ms), 0) AS avgDurationMs
      FROM lifecycle_events JOIN team_members m ON m.id = member_id WHERE m.profile_id = ?
    `).get(profileId)!;
    const total = Number(tasks.totalTasks);
    return ProfileScorecardSchema.parse({
      profileId, ...tasks, ...events, firstPassRate: total ? Number(tasks.firstPassCount) / total : 0,
    });
  }
}
