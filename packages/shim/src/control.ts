import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ApplyRunResultResponseSchema,
  CliTypeSchema,
  CreateRunRequestSchema,
  CreateRunResponseSchema,
  MemberOutputResponseSchema,
  RunDetailResponseSchema,
  RunDiffResponseSchema,
  RunListResponseSchema,
  RunModeSchema,
  TeamRunSchema,
  WorktreeDiffSchema,
  type ApplyRunResultResponse,
  type CliType,
  type CreateRunRequest,
  type FrontierNode,
  type RunDetailResponse,
  type RunMode,
  type TeamRun,
} from "@swarm-it/protocol";
import { ensureDaemonRunning } from "./daemon-control.js";
import { readStdinWithLimit } from "./hook.js";
import { buildCompactRunSummary, formatDurationSec, formatNextStepsText } from "./summary.js";

export interface ControlCliOptions {
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
}

const TERMINAL_RUN_STATUSES = new Set<TeamRun["status"]>(["COMPLETED", "FAILED", "CANCELLED"]);

const nonEmpty = (v?: string): string | undefined => (v && v.trim().length > 0 ? v.trim() : undefined);

function parseModeAlias(raw?: string): RunMode | undefined {
  if (!raw?.trim()) return undefined;
  const norm = raw.trim().toUpperCase();
  if (norm === "AUTO") return undefined;
  if (norm === "OR" || norm === "EXPLORE" || norm === "EXPLORE_OR") return "EXPLORE_OR";
  if (norm === "AND" || norm === "FISSION" || norm === "FISSION_AND") return "FISSION_AND";
  if (norm === "LEAF" || norm === "DIRECT" || norm === "DIRECT_LEAF") return "DIRECT_LEAF";
  return RunModeSchema.parse(norm);
}

function formatAge(iso: string): string {
  const deltaSec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (deltaSec < 60) return `${deltaSec}s ago`;
  if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)}m ago`;
  if (deltaSec < 86400) return `${Math.floor(deltaSec / 3600)}h ago`;
  return `${Math.floor(deltaSec / 86400)}d ago`;
}

async function fetchJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit | undefined,
  schema: { parse(data: unknown): T },
): Promise<T> {
  const res = await fetchImpl(url, init);
  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    let detail = raw;
    try {
      const parsed = JSON.parse(raw) as { message?: string };
      if (parsed?.message) detail = parsed.message;
    } catch {
      // Keep raw text.
    }
    throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
  }
  return schema.parse(await res.json());
}

async function resolveTargetRun(
  daemonUrl: string,
  runIdOrPrefix: string | undefined,
  cwd: string,
  fetchImpl: typeof fetch,
): Promise<TeamRun> {
  const { runs } = await fetchJson(fetchImpl, `${daemonUrl}/api/runs`, undefined, RunListResponseSchema);
  if (runs.length === 0) {
    throw new Error("No runs recorded yet. Trigger one with `swarm-it start \"<requirement>\"`.");
  }
  if (!runIdOrPrefix?.trim()) {
    const absCwd = resolve(cwd);
    const inRepo = runs.find(r => r.repoPath && resolve(r.repoPath) === absCwd);
    return inRepo ?? runs[0]!;
  }
  const needle = runIdOrPrefix.trim();
  const exact = runs.find(r => r.id === needle || r.externalRunId === needle);
  if (exact) return exact;
  const matches = runs.filter(r => r.id.startsWith(needle));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`Ambiguous run ID prefix "${needle}" (matches ${matches.map(m => m.id.slice(0, 12)).join(", ")})`);
  }
  throw new Error(`Unknown run "${needle}"`);
}

async function watchRunUntilStop(options: {
  daemonUrl: string;
  runId: string;
  fetchImpl: typeof fetch;
  stream: NodeJS.WritableStream;
  timeoutSec?: number;
  pollIntervalMs?: number;
  quiet?: boolean;
}): Promise<RunDetailResponse> {
  const {
    daemonUrl,
    runId,
    fetchImpl,
    stream,
    timeoutSec = 1800,
    pollIntervalMs = 500,
    quiet = false,
  } = options;

  const seenEvents = new Set<string>();
  const nodeStates = new Map<string, string>();
  const deadline = Date.now() + timeoutSec * 1000;

  while (true) {
    const detail = await fetchJson(
      fetchImpl,
      `${daemonUrl}/api/runs/${encodeURIComponent(runId)}`,
      undefined,
      RunDetailResponseSchema,
    );

    if (!quiet) {
      for (const node of detail.nodes) {
        const prev = nodeStates.get(node.id);
        if (prev !== node.status) {
          nodeStates.set(node.id, node.status);
          stream.write(
            `  [node:${node.kind}] ${node.title} -> ${node.status}${node.lastOracle ? ` (oracle exit=${node.lastOracle.exitCode})` : ""}\n`,
          );
        }
      }
      for (const evt of detail.events) {
        if (seenEvents.has(evt.id)) continue;
        seenEvents.add(evt.id);
        if (
          [
            "proposal_submitted",
            "node_adjudicated",
            "node_fissioned",
            "node_escalated",
            "oracle_verified",
            "oracle_failed",
            "circuit_broken",
            "hedged_spawn",
            "run_complete",
            "run_fail",
          ].includes(evt.kind)
        ) {
          stream.write(`  [${evt.kind}] ${evt.summary}\n`);
        }
      }
    }

    if (TERMINAL_RUN_STATUSES.has(detail.run.status) || detail.run.status === "AWAITING_HUMAN") {
      return detail;
    }

    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutSec}s waiting for run ${runId} (still ${detail.run.status})`);
    }
    await new Promise(r => setTimeout(r, pollIntervalMs));
  }
}

export const START_USAGE = `Usage: swarm-it start [options] [requirement...]

Triggers an AND-OR Frontier Run from the command line (auto-starting the persistent background daemon
at ~/.swarm-it/local.sqlite).

Options:
  -r, --requirement <text>     Requirement / task description (or positional args, or "-" for stdin)
  --requirement-file <path>    Read requirement text from a file
  -t, --title <title>          Human-readable run title
  -C, --repo <path>            Target git repository path (default: current working directory)
  --base-branch <branch>       Explicit base branch override
  -m, --mode <mode>            auto | or | and | leaf (default: auto via Gate 0)
  --cli <type>                 Primary CLI: codex | agy | dsh | pi | generic
  --workers <c1,c2,...>        Comma-separated worker CLIs (e.g. codex,agy,dsh)
  -k, --candidates <n>         OR exploration contenders K (default: 3)
  -n, --concurrency <n>        Max parallel pulses N (default: 4)
  -v, --verify-cmd <command>   Deterministic external Oracle command (e.g. "pnpm test")
  --max-tools <n>              Max tool calls per pulse before circuit break (default: 60)
  --no-hedging                 Disable speculative straggler hedging
  --human-approval             Pause OR adjudication for human selection in CLI / Web Console
  -w, --wait, --watch          Stream live Frontier progress until completion
  --apply                      Auto-apply verified branch onto workspace when COMPLETED (implies --wait)
  --timeout-sec <sec>          Timeout in seconds when waiting (default: 1800)
  --daemon <url>               Explicit daemon URL
  --json                       Emit compact agent-friendly JSON output
  --full                       With --json, emit the full raw RunDetailResponse payload
  -h, --help                   Show this help message`;

export async function runStartCli(options: ControlCliOptions = {}): Promise<number> {
  const {
    args = [],
    cwd = process.cwd(),
    env = process.env,
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
    pollIntervalMs = 500,
  } = options;

  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        requirement: { type: "string", short: "r" },
        "requirement-file": { type: "string" },
        title: { type: "string", short: "t" },
        repo: { type: "string", short: "C" },
        "base-branch": { type: "string" },
        mode: { type: "string", short: "m" },
        cli: { type: "string" },
        workers: { type: "string" },
        candidates: { type: "string", short: "k" },
        concurrency: { type: "string", short: "n" },
        "verify-cmd": { type: "string", short: "v" },
        "max-tools": { type: "string" },
        "no-hedging": { type: "boolean" },
        "human-approval": { type: "boolean" },
        wait: { type: "boolean", short: "w" },
        watch: { type: "boolean" },
        apply: { type: "boolean" },
        "timeout-sec": { type: "string" },
        daemon: { type: "string" },
        json: { type: "boolean" },
        full: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${START_USAGE}\n`);
      return 0;
    }

    let requirement = nonEmpty(values["requirement-file"])
      ? nonEmpty(readFileSync(resolve(cwd, values["requirement-file"]!), "utf8"))
      : nonEmpty(values.requirement) ?? nonEmpty(positionals.join(" "));
    if (requirement === "-") {
      requirement = nonEmpty(await readStdinWithLimit(stdin));
    }
    if (!requirement) {
      throw new Error("Missing requirement. Pass positional text, --requirement <text>, or --requirement-file <path>.");
    }

    const daemonUrl = await ensureDaemonRunning({
      explicitDaemon: values.daemon,
      env,
      fetchImpl,
      autoStart: true,
    });

    const repoPath = resolve(cwd, nonEmpty(values.repo) ?? ".");
    const mode = parseModeAlias(values.mode);
    const explicitAuto = values.mode?.trim().toLowerCase() === "auto";
    const cliType: CliType | undefined = nonEmpty(values.cli)
      ? CliTypeSchema.parse(values.cli!.trim().toLowerCase())
      : undefined;
    const workerClis: CliType[] | undefined = nonEmpty(values.workers)
      ? values.workers!.split(",").map(s => CliTypeSchema.parse(s.trim().toLowerCase()))
      : undefined;

    const reqBody: CreateRunRequest = CreateRunRequestSchema.parse({
      requirement,
      ...(nonEmpty(values.title) ? { title: nonEmpty(values.title) } : {}),
      repoPath,
      ...(nonEmpty(values["base-branch"]) ? { baseBranch: nonEmpty(values["base-branch"]) } : {}),
      ...(cliType ? { cliType } : {}),
      ...(workerClis && workerClis.length > 0 ? { workerClis } : {}),
      ...(explicitAuto ? { enableGateZero: true } : {}),
      ...(mode ? { mode, enableGateZero: false } : {}),
      ...(values["no-hedging"] ? { enableHedging: false } : {}),
      ...(values.concurrency !== undefined ? { maxConcurrency: Number(values.concurrency) } : {}),
      ...(values.candidates !== undefined ? { candidateCount: Number(values.candidates) } : {}),
      ...(nonEmpty(values["verify-cmd"]) ? { verifyCommand: nonEmpty(values["verify-cmd"]) } : {}),
      ...(values["human-approval"] ? { requireHumanApproval: true } : {}),
      ...(values["max-tools"] !== undefined ? { maxToolCallsPerPulse: Number(values["max-tools"]) } : {}),
    });

    const created = await fetchJson(
      fetchImpl,
      `${daemonUrl}/api/runs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reqBody),
      },
      CreateRunResponseSchema,
    );

    const shouldWait = Boolean(values.wait || values.watch || values.apply);
    const logStream = values.json ? stderr : stdout;

    if (!values.json || shouldWait) {
      logStream.write(
        `Started Frontier Run ${created.run.id} [${created.run.mode}] (${created.run.status}) on ${repoPath}\n` +
          `  Web Console: ${daemonUrl}\n`,
      );
    }

    if (!shouldWait) {
      if (values.json) {
        stdout.write(`${JSON.stringify({ daemonUrl, ...created }, null, 2)}\n`);
      } else {
        stdout.write(`  Track CLI progress: swarm-it watch ${created.run.id.slice(0, 8)}\n`);
      }
      return 0;
    }

    const timeoutSec = values["timeout-sec"] !== undefined ? Number(values["timeout-sec"]) : 1800;
    const finalDetail = await watchRunUntilStop({
      daemonUrl,
      runId: created.run.id,
      fetchImpl,
      stream: logStream,
      timeoutSec,
      pollIntervalMs,
    });

    let applyResult: ApplyRunResultResponse | null = null;
    if (values.apply && finalDetail.run.status === "COMPLETED") {
      applyResult = await fetchJson(
        fetchImpl,
        `${daemonUrl}/api/runs/${encodeURIComponent(created.run.id)}/apply`,
        { method: "POST" },
        ApplyRunResultResponseSchema,
      );
      logStream.write(`  [apply] ${applyResult.message}\n`);
    }

    const compact = buildCompactRunSummary(finalDetail, { daemonUrl, applyResult });
    if (values.json) {
      const payload = values.full
        ? {
            daemonUrl,
            run: finalDetail.run,
            nodes: finalDetail.nodes,
            proposals: finalDetail.proposals,
            ledger: finalDetail.ledger,
            insights: finalDetail.insights,
            ...(applyResult ? { applyResult } : {}),
          }
        : compact;
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      stdout.write(
        `Run ${finalDetail.run.id.slice(0, 8)} finished: ${finalDetail.run.status} in ${formatDurationSec(finalDetail.run)}` +
          `${finalDetail.run.integrationBranch ? ` (branch: ${finalDetail.run.integrationBranch})` : ""}\n`,
      );
      if (finalDetail.run.summary) {
        stdout.write(`Summary: ${finalDetail.run.summary}\n`);
      }
      stdout.write(formatNextStepsText(compact));
    }

    if (finalDetail.run.status === "COMPLETED" || finalDetail.run.status === "AWAITING_HUMAN") {
      return applyResult && !applyResult.applied ? 1 : 0;
    }
    return 1;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it start: ${msg}\n`);
    return 1;
  }
}

export const LIST_USAGE = `Usage: swarm-it list [options]

Lists historical and active runs stored in the shared SQLite database (~/.swarm-it/local.sqlite).

Options:
  --here             Filter runs targeting the current working directory
  -C, --repo <path>  Filter runs targeting <path>
  --status <status>  Filter by status (RUNNING, COMPLETED, FAILED, AWAITING_HUMAN, CANCELLED, QUEUED)
  -n, --limit <n>    Maximum runs to display (default: 20)
  --daemon <url>     Explicit daemon URL
  --json             Emit JSON
  -h, --help         Show this help message`;

export async function runListCli(options: ControlCliOptions = {}): Promise<number> {
  const {
    args = [],
    cwd = process.cwd(),
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values } = parseArgs({
      args,
      options: {
        here: { type: "boolean" },
        repo: { type: "string", short: "C" },
        status: { type: "string" },
        limit: { type: "string", short: "n" },
        daemon: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${LIST_USAGE}\n`);
      return 0;
    }

    const daemonUrl = await ensureDaemonRunning({ explicitDaemon: values.daemon, env, fetchImpl, autoStart: true });
    const { runs } = await fetchJson(fetchImpl, `${daemonUrl}/api/runs`, undefined, RunListResponseSchema);

    const filterRepo = values.repo ? resolve(cwd, values.repo) : values.here ? resolve(cwd) : null;
    const filterStatus = nonEmpty(values.status)?.toUpperCase();
    const limit = values.limit !== undefined ? Math.max(1, Number(values.limit)) : 20;

    const filtered = runs
      .filter(r => (!filterRepo || (r.repoPath && resolve(r.repoPath) === filterRepo)))
      .filter(r => (!filterStatus || r.status === filterStatus))
      .slice(0, limit);

    if (values.json) {
      stdout.write(`${JSON.stringify({ daemonUrl, runs: filtered }, null, 2)}\n`);
      return 0;
    }

    if (filtered.length === 0) {
      stdout.write("No runs found.\n");
      return 0;
    }

    stdout.write(
      `${"ID".padEnd(10)}${"STATUS".padEnd(15)}${"MODE".padEnd(13)}${"NODES".padEnd(8)}${"PULSES".padEnd(8)}${"DURATION".padEnd(10)}${"AGE".padEnd(10)}${"REPO".padEnd(18)}TITLE\n`,
    );
    for (const r of filtered) {
      const repoLabel = r.repoPath ? basename(r.repoPath).slice(0, 16) : "-";
      const nodesLabel = `${r.completedNodes}/${r.totalNodes}`;
      stdout.write(
        `${r.id.slice(0, 8).padEnd(10)}${r.status.padEnd(15)}${r.mode.padEnd(13)}${nodesLabel.padEnd(8)}${String(r.totalMemberCount).padEnd(8)}${formatDurationSec(r).padEnd(10)}${formatAge(r.createdAt).padEnd(10)}${repoLabel.padEnd(18)}${r.title}\n`,
      );
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it list: ${msg}\n`);
    return 1;
  }
}

export const STATUS_USAGE = `Usage: swarm-it status [run-id] [--daemon <url>] [--json [--full]]`;

function renderNodeTree(nodes: FrontierNode[], stdout: NodeJS.WritableStream): void {
  for (const n of nodes) {
    const indent = "  ".repeat(n.depth + 1);
    const oracleTag = n.lastOracle
      ? ` | oracle=${n.lastOracle.passed ? "PASS" : `FAIL(${n.lastOracle.exitCode})`}`
      : "";
    stdout.write(`${indent}- [${n.kind}] ${n.title} (${n.status}${oracleTag}) id=${n.id.slice(0, 8)}\n`);
  }
}

export async function runStatusCli(options: ControlCliOptions = {}): Promise<number> {
  const {
    args = [],
    cwd = process.cwd(),
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        daemon: { type: "string" },
        json: { type: "boolean" },
        full: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${STATUS_USAGE}\n`);
      return 0;
    }

    const daemonUrl = await ensureDaemonRunning({ explicitDaemon: values.daemon, env, fetchImpl, autoStart: true });
    const target = await resolveTargetRun(daemonUrl, positionals[0], cwd, fetchImpl);
    const detail = await fetchJson(
      fetchImpl,
      `${daemonUrl}/api/runs/${encodeURIComponent(target.id)}`,
      undefined,
      RunDetailResponseSchema,
    );

    const compact = buildCompactRunSummary(detail, { daemonUrl });
    if (values.json) {
      stdout.write(`${JSON.stringify(values.full ? detail : compact, null, 2)}\n`);
      return 0;
    }

    const { run, nodes, proposals, ledger, members } = detail;
    stdout.write(`Run ${run.id} — ${run.title}\n`);
    stdout.write(
      `  Status: ${run.status} (${Math.round(run.progressPct)}%) | Mode: ${run.mode} | Duration: ${formatDurationSec(run)} | Tokens: ${run.tokenUsage.totalTokens}\n`,
    );
    const incomplete = run.status === "COMPLETED" && run.completedNodes < run.totalNodes;
    if (incomplete) stdout.write(`  Warning: only ${run.completedNodes}/${run.totalNodes} nodes completed. Review the graph before applying.\n`);
    if (run.repoPath) {
      stdout.write(
        `  Repo:   ${run.repoPath} (base=${run.baseBranch}${run.integrationBranch ? `, branch=${run.integrationBranch}` : ""})\n`,
      );
    }
    if (run.verifyCommand) stdout.write(`  Oracle: ${run.verifyCommand}\n`);
    if (run.summary) stdout.write(`  Summary: ${run.summary}\n`);

    if (nodes.length > 0) {
      stdout.write(`Frontier Graph (${nodes.length} node(s)):\n`);
      renderNodeTree(nodes, stdout);
    }
    if (proposals.length > 0) {
      stdout.write(`OR Proposals (${proposals.length}):\n`);
      for (const p of proposals) {
        const author = members.find(m => m.id === p.memberId);
        const result = p.oracleResult;
        const verdict = result ? `${result.passed ? "PASS" : "FAIL"} (exit ${result.exitCode})` : "no result";
        stdout.write(
          `  - [${p.status}] ${p.title} (${p.cliType}${p.lens ? ` · ${p.lens}` : ""}) id=${p.id.slice(0, 8)} | Oracle: ${verdict}${author ? ` | ${author.name} ${author.status}` : ""}\n`,
        );
      }
    }
    if (ledger.length > 0) {
      stdout.write(`Falsification Ledger (${ledger.length}):\n`);
      for (const e of ledger.slice(-6)) {
        stdout.write(`  - [${e.source}] ${e.constraintRule}\n`);
      }
    }
    if (members.length > 0) {
      stdout.write(`Stateless Pulses (${members.length}):\n`);
      for (const m of members) {
        stdout.write(
          `  - ${m.name} (${m.cliType}${m.model ? `:${m.model}` : ""}) ${m.status} | tools=${m.toolCallCount} | id=${m.id.slice(0, 8)}\n`,
        );
      }
    }
    stdout.write(formatNextStepsText(compact));
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it status: ${msg}\n`);
    return 1;
  }
}

export const WATCH_USAGE = `Usage: swarm-it watch [run-id] [--timeout-sec <sec>] [--daemon <url>] [--json [--full]]`;

export async function runWatchCli(options: ControlCliOptions = {}): Promise<number> {
  const {
    args = [],
    cwd = process.cwd(),
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
    pollIntervalMs = 500,
  } = options;

  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        "timeout-sec": { type: "string" },
        daemon: { type: "string" },
        json: { type: "boolean" },
        full: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${WATCH_USAGE}\n`);
      return 0;
    }

    const daemonUrl = await ensureDaemonRunning({ explicitDaemon: values.daemon, env, fetchImpl, autoStart: true });
    const target = await resolveTargetRun(daemonUrl, positionals[0], cwd, fetchImpl);
    const timeoutSec = values["timeout-sec"] !== undefined ? Number(values["timeout-sec"]) : 1800;
    const detail = await watchRunUntilStop({
      daemonUrl,
      runId: target.id,
      fetchImpl,
      stream: values.json ? stderr : stdout,
      timeoutSec,
      pollIntervalMs,
    });

    const compact = buildCompactRunSummary(detail, { daemonUrl });
    if (values.json) {
      stdout.write(`${JSON.stringify(values.full ? detail : compact, null, 2)}\n`);
    } else {
      stdout.write(`Run ${detail.run.id.slice(0, 8)} settled: ${detail.run.status}\n`);
      stdout.write(formatNextStepsText(compact));
    }
    return detail.run.status === "FAILED" || detail.run.status === "CANCELLED" ? 1 : 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it watch: ${msg}\n`);
    return 1;
  }
}

export const LOGS_USAGE = `Usage: swarm-it logs [run-id] [--member <id-or-name>] [--tail <lines>] [--daemon <url>] [--json]`;

export async function runLogsCli(options: ControlCliOptions = {}): Promise<number> {
  const {
    args = [],
    cwd = process.cwd(),
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        member: { type: "string", short: "m" },
        tail: { type: "string", short: "n" },
        daemon: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${LOGS_USAGE}\n`);
      return 0;
    }

    const daemonUrl = await ensureDaemonRunning({ explicitDaemon: values.daemon, env, fetchImpl, autoStart: true });
    const target = await resolveTargetRun(daemonUrl, positionals[0], cwd, fetchImpl);
    const detail = await fetchJson(
      fetchImpl,
      `${daemonUrl}/api/runs/${encodeURIComponent(target.id)}`,
      undefined,
      RunDetailResponseSchema,
    );

    const needle = nonEmpty(values.member);
    const selectedMembers = needle
      ? detail.members.filter(m => m.id === needle || m.id.startsWith(needle) || m.name.includes(needle))
      : detail.members;
    const tailLines = values.tail !== undefined ? Math.max(1, Number(values.tail)) : 120;

    const outputs: Array<{ memberId: string; name: string; cliType: CliType; status: string; output: string }> = [];
    for (const m of selectedMembers) {
      const res = await fetchJson(
        fetchImpl,
        `${daemonUrl}/api/members/${encodeURIComponent(m.id)}/output`,
        undefined,
        MemberOutputResponseSchema,
      );
      const lines = res.output ? res.output.split(/\r?\n/).slice(-tailLines).join("\n") : "";
      outputs.push({ memberId: m.id, name: m.name, cliType: m.cliType, status: m.status, output: lines });
    }

    if (values.json) {
      stdout.write(`${JSON.stringify({ runId: target.id, outputs, recentEvents: detail.events.slice(-30) }, null, 2)}\n`);
      return 0;
    }

    for (const item of outputs) {
      stdout.write(`=== Pulse ${item.name} (${item.cliType}, ${item.status}, id=${item.memberId.slice(0, 8)}) ===\n`);
      stdout.write(`${item.output.trim() || "(no active PTY ring-buffer output in current daemon memory)"}\n\n`);
    }
    if (detail.events.length > 0) {
      stdout.write(`=== Recent Run Events (${Math.min(15, detail.events.length)}/${detail.events.length}) ===\n`);
      for (const e of detail.events.slice(-15)) {
        stdout.write(`  [${e.createdAt.slice(11, 19)}] ${e.kind}: ${e.summary}\n`);
      }
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it logs: ${msg}\n`);
    return 1;
  }
}

export const DIFF_USAGE = `Usage: swarm-it diff [run-id] [--stat] [--member <id>] [--daemon <url>] [--json]`;

export async function runDiffCli(options: ControlCliOptions = {}): Promise<number> {
  const {
    args = [],
    cwd = process.cwd(),
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        stat: { type: "boolean" },
        member: { type: "string", short: "m" },
        daemon: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${DIFF_USAGE}\n`);
      return 0;
    }

    const daemonUrl = await ensureDaemonRunning({ explicitDaemon: values.daemon, env, fetchImpl, autoStart: true });
    let diff;
    if (nonEmpty(values.member)) {
      diff = await fetchJson(
        fetchImpl,
        `${daemonUrl}/api/members/${encodeURIComponent(values.member!.trim())}/diff`,
        undefined,
        WorktreeDiffSchema,
      );
    } else {
      const target = await resolveTargetRun(daemonUrl, positionals[0], cwd, fetchImpl);
      diff = (
        await fetchJson(
          fetchImpl,
          `${daemonUrl}/api/runs/${encodeURIComponent(target.id)}/diff`,
          undefined,
          RunDiffResponseSchema,
        )
      ).diff;
    }

    if (values.json) {
      stdout.write(`${JSON.stringify(diff, null, 2)}\n`);
      return 0;
    }

    stdout.write(`Branch ${diff.branchName} vs ${diff.baseBranch} (${diff.files.length} file(s), ${diff.aheadCommits} commit(s))\n`);
    for (const f of diff.files) {
      stdout.write(`  ${f.status.padEnd(3)} ${f.path}\n`);
    }
    if (!values.stat && diff.unifiedDiff.trim()) {
      stdout.write(`\n${diff.unifiedDiff}`);
      if (!diff.unifiedDiff.endsWith("\n")) stdout.write("\n");
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it diff: ${msg}\n`);
    return 1;
  }
}

export const APPLY_USAGE = `Usage: swarm-it apply [run-id] [--daemon <url>] [--json]`;

export async function runApplyCli(options: ControlCliOptions = {}): Promise<number> {
  const {
    args = [],
    cwd = process.cwd(),
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        daemon: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${APPLY_USAGE}\n`);
      return 0;
    }

    const daemonUrl = await ensureDaemonRunning({ explicitDaemon: values.daemon, env, fetchImpl, autoStart: true });
    const target = await resolveTargetRun(daemonUrl, positionals[0], cwd, fetchImpl);
    const res = await fetchJson(
      fetchImpl,
      `${daemonUrl}/api/runs/${encodeURIComponent(target.id)}/apply`,
      { method: "POST" },
      ApplyRunResultResponseSchema,
    );

    if (values.json) stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    else stdout.write(`${res.message}\n`);
    return res.applied ? 0 : 1;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it apply: ${msg}\n`);
    return 1;
  }
}

export const CANCEL_USAGE = `Usage: swarm-it cancel [run-id] [--daemon <url>] [--json]`;

export async function runCancelCli(options: ControlCliOptions = {}): Promise<number> {
  const {
    args = [],
    cwd = process.cwd(),
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        daemon: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${CANCEL_USAGE}\n`);
      return 0;
    }

    const daemonUrl = await ensureDaemonRunning({ explicitDaemon: values.daemon, env, fetchImpl, autoStart: true });
    const target = await resolveTargetRun(daemonUrl, positionals[0], cwd, fetchImpl);
    const cancelled = await fetchJson(
      fetchImpl,
      `${daemonUrl}/api/runs/${encodeURIComponent(target.id)}/cancel`,
      { method: "POST" },
      TeamRunSchema,
    );

    if (values.json) stdout.write(`${JSON.stringify(cancelled, null, 2)}\n`);
    else stdout.write(`Cancelled run ${cancelled.id} (${cancelled.title})\n`);
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it cancel: ${msg}\n`);
    return 1;
  }
}
