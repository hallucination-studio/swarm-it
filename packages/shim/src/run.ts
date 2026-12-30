import { spawn, type StdioOptions } from "node:child_process";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import {
  CliTypeSchema,
  DEFAULT_DAEMON_PORT,
  WebhookIngestRequestSchema,
  WebhookIngestResponseSchema,
  type CliType,
  type WebhookIngestResponse,
} from "@swarm-it/protocol";

export const RUN_USAGE = `Usage: swarm-it run [options] -- <command...>

Options:
  --daemon <url>         Daemon base URL (default: SWARM_DAEMON_URL or http://127.0.0.1:${DEFAULT_DAEMON_PORT})
  --run-id <id>          Explicit run ID / external run correlation ID
  --title <title>        Human-readable run title
  --requirement <text>   Requirement description for the run
  --repo <path>          Working repository path (default: current working directory)
  --cli <type>           CLI type: codex | agy | pi | generic (default: inferred from command)
  --token <token>        Optional bearer token for /api/webhooks/ingest
  -h, --help             Show this help message`;

export interface ParsedRunArgs {
  help: boolean;
  daemonUrl: string;
  runId?: string;
  title?: string;
  requirement?: string;
  repoPath: string;
  cliType: CliType;
  ingestToken?: string;
  command: string[];
}

export interface RunCommandOptions {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
  spawnImpl?: typeof spawn;
  stdio?: StdioOptions;
}

const nonEmpty = (value?: string): string | undefined =>
  value && value.trim().length > 0 ? value.trim() : undefined;

export function inferCliTypeFromCommand(commandName?: string): CliType {
  if (!commandName) return "generic";
  const name = basename(commandName).toLowerCase().replace(/\.(cmd|exe|bat|sh|js|mjs|cjs)$/, "");
  if (name === "codex") return "codex";
  if (name === "agy" || name === "anti" || name === "antigravity") return "agy";
  if (name === "dsh") return "dsh";
  if (name === "pi") return "pi";
  return "generic";
}

export function parseRunArgs(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): ParsedRunArgs {
  const sepIndex = args.indexOf("--");
  const optionArgs = sepIndex >= 0 ? args.slice(0, sepIndex) : args;
  const trailingCommand = sepIndex >= 0 ? args.slice(sepIndex + 1) : [];

  const { values, positionals } = parseArgs({
    args: optionArgs,
    options: {
      daemon: { type: "string" },
      "run-id": { type: "string" },
      title: { type: "string" },
      requirement: { type: "string" },
      repo: { type: "string" },
      cli: { type: "string" },
      token: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });

  const command = sepIndex >= 0 ? trailingCommand : positionals;
  const daemonUrl = (
    nonEmpty(values.daemon) ??
    nonEmpty(env.SWARM_DAEMON_URL) ??
    `http://127.0.0.1:${DEFAULT_DAEMON_PORT}`
  ).replace(/\/+$/, "");

  const explicitCli = nonEmpty(values.cli)?.toLowerCase();
  const envCli = nonEmpty(env.SWARM_CLI_TYPE)?.toLowerCase();
  const cliType: CliType = explicitCli
    ? CliTypeSchema.parse(explicitCli)
    : envCli && CliTypeSchema.safeParse(envCli).success
      ? CliTypeSchema.parse(envCli)
      : inferCliTypeFromCommand(command[0]);

  const repoPath = nonEmpty(values.repo) ?? cwd;
  const cmdDisplay = command.join(" ");
  const runId = nonEmpty(values["run-id"]);
  const explicitTitle = nonEmpty(values.title);
  const explicitRequirement = nonEmpty(values.requirement);
  const requirement = runId
    ? explicitRequirement
    : (explicitRequirement ?? explicitTitle ?? cmdDisplay);
  const title = runId
    ? explicitTitle
    : (explicitTitle ?? requirement?.slice(0, 80));

  return {
    help: Boolean(values.help),
    daemonUrl,
    runId,
    title,
    requirement,
    repoPath,
    cliType,
    ingestToken: nonEmpty(values.token) ?? nonEmpty(env.SWARM_INGEST_TOKEN) ?? nonEmpty(env.SWARM_TOKEN),
    command,
  };
}

async function postIngest(
  daemonUrl: string,
  payload: unknown,
  fetchImpl: typeof fetch,
  ingestToken?: string,
): Promise<WebhookIngestResponse> {
  const validated = WebhookIngestRequestSchema.parse(payload);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (ingestToken) headers.Authorization = `Bearer ${ingestToken}`;

  const response = await fetchImpl(`${daemonUrl}/api/webhooks/ingest`, {
    method: "POST",
    headers,
    body: JSON.stringify(validated),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Ingest webhook returned HTTP ${response.status}${text ? `: ${text}` : ""}`);
  }
  return WebhookIngestResponseSchema.parse(await response.json());
}

export async function runWrappedCommand(options: RunCommandOptions = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    cwd = process.cwd(),
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
    spawnImpl = spawn,
    stdio = "inherit",
  } = options;

  let parsed: ParsedRunArgs;
  try {
    parsed = parseRunArgs(args, env, cwd);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it run: ${message}\n${RUN_USAGE}\n`);
    return 1;
  }

  if (parsed.help) {
    stdout.write(`${RUN_USAGE}\n`);
    return 0;
  }

  if (parsed.command.length === 0) {
    stderr.write(`swarm-it run: Missing command after "--"\n${RUN_USAGE}\n`);
    return 1;
  }

  const cmdDisplay = parsed.command.join(" ");
  let ingestResponse: WebhookIngestResponse;
  try {
    ingestResponse = await postIngest(
      parsed.daemonUrl,
      {
        ...(parsed.runId ? { runId: parsed.runId, externalRunId: parsed.runId } : {}),
        run: {
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
          ...(parsed.requirement !== undefined ? { requirement: parsed.requirement } : {}),
          repoPath: parsed.repoPath,
          cliType: parsed.cliType,
          status: "RUNNING",
        },
        externalMemberId: "lead",
        member: {
          name: `${parsed.cliType}-lead`,
          role: "LEAD",
          cliType: parsed.cliType,
          status: "ACTIVE",
          currentWork: `Running ${cmdDisplay}`,
        },
        event: {
          kind: "run_start",
          summary: `Started ${cmdDisplay}`,
        },
      },
      fetchImpl,
      parsed.ingestToken,
    );

    if (!ingestResponse.member) {
      ingestResponse = await postIngest(
        parsed.daemonUrl,
        {
          runId: ingestResponse.run.id,
          externalMemberId: "lead",
          member: {
            name: `${parsed.cliType}-lead`,
            role: "LEAD",
            cliType: parsed.cliType,
            status: "ACTIVE",
            currentWork: `Running ${cmdDisplay}`,
          },
          event: {
            kind: "member_spawn",
            summary: `Spawned ${parsed.cliType}-lead`,
          },
        },
        fetchImpl,
        parsed.ingestToken,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it run: ${message}\n`);
    return 1;
  }

  const { run, member, webhookToken } = ingestResponse;
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    SWARM_DAEMON_URL: parsed.daemonUrl,
    SWARM_RUN_ID: run.id,
    ...(member?.id
      ? {
          SWARM_MEMBER_ID: member.id,
          SWARM_WEBHOOK_URL: `${parsed.daemonUrl}/api/webhooks/lifecycle/${encodeURIComponent(member.id)}`,
        }
      : {}),
    ...(webhookToken ? { SWARM_TOKEN: webhookToken } : {}),
  };

  const [cmd, ...cmdArgs] = parsed.command;
  const childResult = await new Promise<{ exitCode: number; errorMessage?: string }>((resolve) => {
    const child = spawnImpl(cmd, cmdArgs, {
      cwd: parsed.repoPath,
      env: childEnv,
      stdio,
    });

    let settled = false;
    const onSigInt = () => {
      child.kill("SIGINT");
    };
    const onSigTerm = () => {
      child.kill("SIGTERM");
    };
    const cleanup = () => {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    };
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ exitCode: 1, errorMessage: err.message });
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        resolve({ exitCode: 0 });
      } else {
        const reason = signal
          ? `Command terminated by signal ${signal}`
          : `Command exited with code ${code ?? 1}`;
        resolve({ exitCode: code ?? 1, errorMessage: reason });
      }
    });
  });

  if (childResult.errorMessage && childResult.exitCode !== 0 && !childResult.errorMessage.startsWith("Command ")) {
    stderr.write(`swarm-it run: failed to spawn "${cmd}": ${childResult.errorMessage}\n`);
  }

  try {
    if (childResult.exitCode === 0) {
      await postIngest(
        parsed.daemonUrl,
        {
          runId: run.id,
          ...(member?.id ? { memberId: member.id } : {}),
          run: {
            status: "COMPLETED",
            progressPct: 100,
          },
          ...(member?.id
            ? {
                member: {
                  status: "COMPLETED",
                  currentWork: `Completed ${cmdDisplay}`,
                },
              }
            : {}),
          event: {
            kind: "run_complete",
            summary: `Command exited with code 0`,
          },
          progress: {
            progressPct: 100,
          },
        },
        fetchImpl,
        parsed.ingestToken,
      );
    } else {
      const failureSummary = childResult.errorMessage ?? `Command exited with code ${childResult.exitCode}`;
      await postIngest(
        parsed.daemonUrl,
        {
          runId: run.id,
          ...(member?.id ? { memberId: member.id } : {}),
          run: {
            status: "FAILED",
            summary: failureSummary,
          },
          ...(member?.id
            ? {
                member: {
                  status: "FAILED",
                  currentWork: failureSummary,
                },
              }
            : {}),
          event: {
            kind: "run_fail",
            summary: failureSummary,
            error: failureSummary,
          },
        },
        fetchImpl,
        parsed.ingestToken,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it run: failed to report exit telemetry: ${message}\n`);
  }

  return childResult.exitCode;
}
