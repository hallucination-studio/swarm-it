import { parseArgs } from "node:util";
import {
  CliTypeSchema,
  DEFAULT_DAEMON_PORT,
  MemberRoleSchema,
  MemberStatusSchema,
  RunEventKindSchema,
  RunStatusSchema,
  TokenUsageModeSchema,
  WebhookIngestRequestSchema,
  WebhookIngestResponseSchema,
  type TokenUsageInput,
  type WebhookIngestRequest,
} from "@swarm-it/protocol";

export const EMIT_USAGE = `Usage: swarm-it emit [options]

Options:
  --daemon <url>               Daemon base URL (default: SWARM_DAEMON_URL or http://127.0.0.1:${DEFAULT_DAEMON_PORT})
  --run-id <id>                Daemon run ID (falls back to SWARM_RUN_ID if neither run ID flag is set)
  --external-run-id <id>       External run correlation ID
  --member <id>                Existing daemon member ID
  --external-member-id <id>    External member correlation ID
  --parent <id>                Parent external member ID
  --name <name>                Member display name
  --role <role>                Member role: LEAD | WORKER | SCOUT | REVIEWER
  --cli <type>                 CLI type: codex | agy | pi | generic
  --model <model>              Member model identifier
  --event <kind>               Event kind (run_start, member_spawn, turn_start, pre_tool_use, post_tool_use, progress, token_usage, member_update, stop, session_end, interrupt, run_update, run_complete, run_fail)
  --status <status>            Member status or run status
  --work <text>                Current work description for member
  --tool <name>                Current or event tool name
  --summary <text>             Event or run summary
  --error <text>               Error message for event
  --duration-ms <ms>           Event duration in milliseconds
  --title <title>              Run title
  --requirement <text>         Run requirement text
  --repo <path>                Run repository path
  --progress <0..100>          Overall progress percentage
  --completed <n>              Completed work count for progress
  --total <n>                  Total work count for progress
  --input-tokens <n>           Input token count
  --output-tokens <n>          Output token count
  --cache-read-tokens <n>      Cache read token count
  --cache-write-tokens <n>     Cache write token count
  --total-tokens <n>           Total token count
  --usage-mode <mode>          Token usage mode: delta | cumulative
  --token <token>              Optional bearer token for /api/webhooks/ingest
  -h, --help                   Show this help message`;

export interface EmitCommandOptions {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
}

export interface BuiltEmitTelemetry {
  help: boolean;
  daemonUrl: string;
  ingestToken?: string;
  payload: WebhookIngestRequest;
}

const nonEmpty = (value?: string): string | undefined =>
  value && value.trim().length > 0 ? value.trim() : undefined;

function parseStrictNonNegInt(raw: string, flag: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer for ${flag}: "${raw}"`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`Invalid integer for ${flag}: "${raw}"`);
  }
  return num;
}

function parseStrictNumber(raw: string, flag: string): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new Error(`Invalid number for ${flag}: "${raw}"`);
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid number for ${flag}: "${raw}"`);
  }
  return num;
}

export function buildEmitPayload(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): BuiltEmitTelemetry {
  const { values } = parseArgs({
    args,
    options: {
      daemon: { type: "string" },
      "run-id": { type: "string" },
      "external-run-id": { type: "string" },
      member: { type: "string" },
      "external-member-id": { type: "string" },
      parent: { type: "string" },
      name: { type: "string" },
      role: { type: "string" },
      cli: { type: "string" },
      model: { type: "string" },
      event: { type: "string" },
      status: { type: "string" },
      work: { type: "string" },
      tool: { type: "string" },
      summary: { type: "string" },
      error: { type: "string" },
      "duration-ms": { type: "string" },
      title: { type: "string" },
      requirement: { type: "string" },
      repo: { type: "string" },
      progress: { type: "string" },
      completed: { type: "string" },
      total: { type: "string" },
      "input-tokens": { type: "string" },
      "output-tokens": { type: "string" },
      "cache-read-tokens": { type: "string" },
      "cache-write-tokens": { type: "string" },
      "total-tokens": { type: "string" },
      "usage-mode": { type: "string" },
      token: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
    strict: true,
  });

  const daemonUrl = (
    nonEmpty(values.daemon) ??
    nonEmpty(env.SWARM_DAEMON_URL) ??
    `http://127.0.0.1:${DEFAULT_DAEMON_PORT}`
  ).replace(/\/+$/, "");

  const ingestToken =
    nonEmpty(values.token) ?? nonEmpty(env.SWARM_INGEST_TOKEN) ?? nonEmpty(env.SWARM_TOKEN);

  if (values.help) {
    return { help: true, daemonUrl, ingestToken, payload: {} };
  }

  const explicitRunId = nonEmpty(values["run-id"]);
  const externalRunId = nonEmpty(values["external-run-id"]);
  const runId = explicitRunId ?? (!externalRunId ? nonEmpty(env.SWARM_RUN_ID) : undefined);

  const memberId = nonEmpty(values.member);
  const externalMemberId = nonEmpty(values["external-member-id"]);
  const parentExternalMemberId = nonEmpty(values.parent);

  const cliType = values.cli !== undefined ? CliTypeSchema.parse(values.cli.trim().toLowerCase()) : undefined;
  const role = values.role !== undefined ? MemberRoleSchema.parse(values.role.trim().toUpperCase()) : undefined;
  const eventKind = values.event !== undefined ? RunEventKindSchema.parse(values.event.trim()) : undefined;

  const work = nonEmpty(values.work);
  const memberName = nonEmpty(values.name);
  const model = nonEmpty(values.model);
  const toolName = nonEmpty(values.tool);
  const summary = nonEmpty(values.summary);
  const errorText = nonEmpty(values.error);
  const durationMs =
    values["duration-ms"] !== undefined
      ? parseStrictNumber(values["duration-ms"], "--duration-ms")
      : undefined;

  const title = nonEmpty(values.title);
  const requirement = nonEmpty(values.requirement);
  const repoPath = nonEmpty(values.repo);

  const hasMemberEvent =
    eventKind === "member_spawn" ||
    eventKind === "member_update" ||
    eventKind === "turn_start" ||
    eventKind === "pre_tool_use" ||
    eventKind === "post_tool_use" ||
    eventKind === "stop" ||
    eventKind === "session_end" ||
    eventKind === "interrupt";

  const hasMemberContext = Boolean(
    memberId ||
      externalMemberId ||
      parentExternalMemberId ||
      role ||
      memberName ||
      model ||
      work ||
      toolName ||
      hasMemberEvent,
  );

  let memberStatus: string | undefined;
  let runStatus: string | undefined;
  if (values.status !== undefined) {
    const normalizedStatus = values.status.trim().toUpperCase();
    const isRunEvent =
      eventKind === "run_start" ||
      eventKind === "run_update" ||
      eventKind === "run_complete" ||
      eventKind === "run_fail";

    if (hasMemberContext && !isRunEvent) {
      memberStatus = MemberStatusSchema.parse(normalizedStatus);
    } else if (!hasMemberContext && RunStatusSchema.safeParse(normalizedStatus).success) {
      runStatus = RunStatusSchema.parse(normalizedStatus);
    } else {
      memberStatus = MemberStatusSchema.parse(normalizedStatus);
    }
  }

  const usage: TokenUsageInput = {};
  if (values["input-tokens"] !== undefined) {
    usage.inputTokens = parseStrictNonNegInt(values["input-tokens"], "--input-tokens");
  }
  if (values["output-tokens"] !== undefined) {
    usage.outputTokens = parseStrictNonNegInt(values["output-tokens"], "--output-tokens");
  }
  if (values["cache-read-tokens"] !== undefined) {
    usage.cacheReadTokens = parseStrictNonNegInt(
      values["cache-read-tokens"],
      "--cache-read-tokens",
    );
  }
  if (values["cache-write-tokens"] !== undefined) {
    usage.cacheWriteTokens = parseStrictNonNegInt(
      values["cache-write-tokens"],
      "--cache-write-tokens",
    );
  }
  if (values["total-tokens"] !== undefined) {
    usage.totalTokens = parseStrictNonNegInt(values["total-tokens"], "--total-tokens");
  }
  if (values["usage-mode"] !== undefined) {
    usage.mode = TokenUsageModeSchema.parse(values["usage-mode"].trim().toLowerCase());
  }

  const progress: NonNullable<WebhookIngestRequest["progress"]> = {};
  if (values.progress !== undefined) {
    progress.progressPct = parseStrictNumber(values.progress, "--progress");
  }
  if (values.completed !== undefined) {
    progress.completed = parseStrictNonNegInt(values.completed, "--completed");
  }
  if (values.total !== undefined) {
    progress.total = parseStrictNonNegInt(values.total, "--total");
  }

  const runPatch: NonNullable<WebhookIngestRequest["run"]> = {
    ...(title ? { title } : {}),
    ...(requirement ? { requirement } : {}),
    ...(repoPath ? { repoPath } : {}),
    ...(cliType && !hasMemberContext ? { cliType } : {}),
    ...(runStatus ? { status: RunStatusSchema.parse(runStatus) } : {}),
    ...(progress.progressPct !== undefined ? { progressPct: progress.progressPct } : {}),
    ...(summary && !eventKind ? { summary } : {}),
  };

  const memberPatch: NonNullable<WebhookIngestRequest["member"]> = {
    ...(memberName ? { name: memberName } : {}),
    ...(role ? { role } : {}),
    ...(cliType && hasMemberContext ? { cliType } : {}),
    ...(model ? { model } : {}),
    ...(memberStatus ? { status: MemberStatusSchema.parse(memberStatus) } : {}),
    ...(work ? { currentWork: work } : {}),
    ...(toolName ? { currentTool: toolName } : {}),
  };

  const rawPayloadObj: WebhookIngestRequest = {
    ...(runId ? { runId } : {}),
    ...(externalRunId ? { externalRunId } : {}),
    ...(Object.keys(runPatch).length > 0 ? { run: runPatch } : {}),
    ...(memberId ? { memberId } : {}),
    ...(externalMemberId ? { externalMemberId } : {}),
    ...(parentExternalMemberId ? { parentExternalMemberId } : {}),
    ...(Object.keys(memberPatch).length > 0 ? { member: memberPatch } : {}),
    ...(eventKind
      ? {
          event: {
            kind: eventKind,
            ...(summary ?? work ? { summary: summary ?? work } : {}),
            ...(toolName ? { toolName } : {}),
            ...(errorText ? { error: errorText } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
        }
      : {}),
    ...(Object.keys(progress).length > 0 ? { progress } : {}),
    ...(Object.keys(usage).length > 0 ? { usage } : {}),
    ...(cliType && !hasMemberContext ? { cliType } : {}),
  };

  if (Object.keys(rawPayloadObj).length === 0) {
    throw new Error("No telemetry options provided");
  }

  const payload = WebhookIngestRequestSchema.parse(rawPayloadObj);
  return { help: false, daemonUrl, ingestToken, payload };
}

export async function runEmitCli(options: EmitCommandOptions = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  let built: BuiltEmitTelemetry;
  try {
    built = buildEmitPayload(args, env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it emit: ${message}\n${EMIT_USAGE}\n`);
    return 1;
  }

  if (built.help) {
    stdout.write(`${EMIT_USAGE}\n`);
    return 0;
  }

  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (built.ingestToken) headers.Authorization = `Bearer ${built.ingestToken}`;

    const response = await fetchImpl(`${built.daemonUrl}/api/webhooks/ingest`, {
      method: "POST",
      headers,
      body: JSON.stringify(built.payload),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`Ingest webhook returned HTTP ${response.status}${text ? `: ${text}` : ""}`);
    }
    const parsedResponse = WebhookIngestResponseSchema.parse(await response.json());
    stdout.write(`${JSON.stringify(parsedResponse)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it emit: ${message}\n`);
    return 1;
  }
}
