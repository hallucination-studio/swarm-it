import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  AdjudicateNodeRequestSchema,
  AdjudicateNodeResponseSchema,
  CalibrateRouterRequestSchema,
  CalibrateRouterResponseSchema,
  CapabilityDomainSchema,
  CliTypeSchema,
  CreateFalsificationRequestSchema,
  DEFAULT_DAEMON_PORT,
  DeliverNodeRequestSchema,
  DeliverNodeResponseSchema,
  EscalateNodeRequestSchema,
  EscalateNodeResponseSchema,
  FalsificationEntrySchema,
  FalsificationSourceSchema,
  FissionNodeRequestSchema,
  FissionNodeResponseSchema,
  ProposalCritiqueInputSchema,
  ProposedSliceSchema,
  RouterProfilesResponseSchema,
  SubmitProposalRequestSchema,
  SubmitProposalResponseSchema,
  type ProposedSlice,
} from "@swarm-it/protocol";
import { z } from "zod";

export const PROPOSE_USAGE = `Usage: swarm-it propose --title <title> [options] [summary...]

Options:
  --title <title>            Proposal / hypothesis title (required)
  --summary <text>           Proposal summary & spike findings (or positional)
  --summary-file <path>      Read proposal summary from file
  --contract <spec>          Proposed frozen interface contract
  --contract-file <path>     Read proposed contract from file
  --verify-cmd <command>     Proposed deterministic verification command
  --coupling-score <0..10>   Interface decoupling score (10 = zero cross-slice coupling)
  --slices-json <json>       JSON array of proposed AND slices ({ key?, title, prompt, allowedPaths?, verifyCommand?, dependsOn? })
  --slices-file <path>       Read JSON array of proposed AND slices from file
  --lens <lens>              Exploration lens label
  --cli <type>               codex | agy | pi | generic
  --node-id <id>             Target OR node ID (default: SWARM_NODE_ID)
  --run-id <id>              Run ID (default: SWARM_RUN_ID)
  --daemon <url>             Daemon URL (default: SWARM_DAEMON_URL or http://127.0.0.1:${DEFAULT_DAEMON_PORT})
  -h, --help                 Show this help message`;

export const ADJUDICATE_USAGE = `Usage: swarm-it adjudicate --winner <proposal-id> [options] [rationale...]

Options:
  --winner <proposal-id>     Winning proposal ID (required)
  --rationale <text>         Evidence-backed selection rationale (or positional)
  --rationale-file <path>    Read selection rationale from file
  --contract <spec>          Frozen contract override for downstream AND build
  --contract-file <path>     Read frozen contract override from file
  --verify-cmd <command>     Deterministic Oracle command override
  --slices-json <json>       JSON array of AND slices to spawn
  --slices-file <path>       Read JSON array of AND slices from file
  --critiques-json <json>    JSON array of { proposalId, score, critique? }
  --critiques-file <path>    Read critiques JSON array from file
  --node-id <id>             Target OR node ID (default: SWARM_NODE_ID)
  --run-id <id>              Run ID (default: SWARM_RUN_ID)
  --daemon <url>             Daemon URL
  -h, --help                 Show this help message`;

export const FISSION_USAGE = `Usage: swarm-it fission [options]

Options:
  --slices-json <json>       JSON array of child AND slices
  --slices-file <path>       Read JSON array of child AND slices from file
  --slice <spec>             Repeatable shorthand: "Title::Prompt[::path1,path2]"
  --contract <spec>          Frozen shared interface contract for children
  --contract-file <path>     Read frozen shared interface contract from file
  --verify-cmd <command>     Subsystem integration Oracle command
  --node-id <id>             Target node ID (default: SWARM_NODE_ID)
  --run-id <id>              Run ID (default: SWARM_RUN_ID)
  --daemon <url>             Daemon URL
  -h, --help                 Show this help message`;

export const ESCALATE_USAGE = `Usage: swarm-it escalate [options] [reason...]

Options:
  --reason <text>            Blocker or ambiguity requiring OR tournament breakout
  --candidates <2..12>       Number of parallel competing branches to spawn
  --hypothesis <text>        Repeatable competing hypothesis prompt
  --hypotheses-json <json>   JSON array of competing hypothesis strings
  --node-id <id>             Target node ID (default: SWARM_NODE_ID)
  --run-id <id>              Run ID (default: SWARM_RUN_ID)
  --daemon <url>             Daemon URL
  -h, --help                 Show this help message`;

export const DELIVER_USAGE = `Usage: swarm-it deliver [options] [summary...]

Options:
  --summary <text>           Concise summary of verified deliverable (or positional)
  --summary-file <path>      Read deliverable summary from file
  --node-id <id>             Target node ID (default: SWARM_NODE_ID)
  --run-id <id>              Run ID (default: SWARM_RUN_ID)
  --daemon <url>             Daemon URL
  -h, --help                 Show this help message`;

export const LEDGER_USAGE = `Usage:
  swarm-it ledger list [--run-id <id>] [--daemon <url>]
  swarm-it ledger add --hypothesis <text> --evidence <text> [--rule <text>] [--source <source>] [--node-id <id>]`;

export const CALIBRATE_USAGE = `Usage:
  swarm-it calibrate [--cli codex,agy,pi] [--domains frontend-ui,backend-systems,repo-debug] [--timeout-ms 75000] [--quick] [--list] [--daemon <url>]`;

export interface FrontierCliOptions {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
}

const nonEmpty = (value?: string): string | undefined =>
  value && value.trim().length > 0 ? value.trim() : undefined;

function resolveFrontierContext(
  explicitDaemon: string | undefined,
  explicitRunId: string | undefined,
  explicitNodeId: string | undefined,
  env: NodeJS.ProcessEnv,
  requireNode = true,
) {
  const daemonUrl = (
    nonEmpty(explicitDaemon) ??
    nonEmpty(env.SWARM_DAEMON_URL) ??
    `http://127.0.0.1:${DEFAULT_DAEMON_PORT}`
  ).replace(/\/+$/, "");
  const runId = nonEmpty(explicitRunId) ?? nonEmpty(env.SWARM_RUN_ID);
  if (!runId) {
    throw new Error("Missing --run-id or SWARM_RUN_ID environment variable");
  }
  const nodeId = nonEmpty(explicitNodeId) ?? nonEmpty(env.SWARM_NODE_ID);
  if (requireNode && !nodeId) {
    throw new Error("Missing --node-id or SWARM_NODE_ID environment variable");
  }
  return { daemonUrl, runId, nodeId };
}

function parseSlicesInput(rawJson?: string, filePath?: string): ProposedSlice[] {
  const fileText = nonEmpty(filePath) ? readFileSync(nonEmpty(filePath)!, "utf8") : undefined;
  const trimmed = nonEmpty(fileText) ?? nonEmpty(rawJson);
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return z.array(ProposedSliceSchema).parse(parsed);
}

function readTextOption(inlineVal?: string, filePath?: string): string | undefined {
  if (nonEmpty(filePath)) {
    return nonEmpty(readFileSync(nonEmpty(filePath)!, "utf8"));
  }
  return nonEmpty(inlineVal);
}

function parseShorthandSlice(spec: string): ProposedSlice {
  const parts = spec.split("::").map(s => s.trim());
  if (parts.length < 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid --slice "${spec}" (expected "Title::Prompt[::path1,path2]")`);
  }
  const allowedPaths = parts[2]
    ? parts[2].split(",").map(p => p.trim()).filter(Boolean)
    : [];
  return ProposedSliceSchema.parse({
    title: parts[0],
    prompt: parts[1],
    allowedPaths,
  });
}

async function postJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  body: unknown,
  schema: { parse(data: unknown): T },
): Promise<T> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}${text ? `: ${text}` : ""}`);
  }
  return schema.parse(await response.json());
}

export async function runProposeCli(options: FrontierCliOptions = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        title: { type: "string" },
        summary: { type: "string", short: "m" },
        "summary-file": { type: "string" },
        contract: { type: "string" },
        "contract-file": { type: "string" },
        "verify-cmd": { type: "string" },
        "coupling-score": { type: "string" },
        "slices-json": { type: "string" },
        "slices-file": { type: "string" },
        lens: { type: "string" },
        cli: { type: "string" },
        "node-id": { type: "string" },
        "run-id": { type: "string" },
        daemon: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${PROPOSE_USAGE}\n`);
      return 0;
    }

    const { daemonUrl, runId, nodeId } = resolveFrontierContext(
      values.daemon,
      values["run-id"],
      values["node-id"],
      env,
      true,
    );
    const title = nonEmpty(values.title);
    if (!title) throw new Error("Missing required --title <proposal-title>");
    const summary = readTextOption(values.summary, values["summary-file"]) ?? nonEmpty(positionals.join(" "));
    if (!summary) throw new Error("Missing required --summary <text>");

    const couplingScore = values["coupling-score"] !== undefined
      ? Number(values["coupling-score"])
      : undefined;
    if (couplingScore !== undefined && (!Number.isFinite(couplingScore) || couplingScore < 0 || couplingScore > 10)) {
      throw new Error("--coupling-score must be between 0 and 10");
    }

    const cliRaw = nonEmpty(values.cli) ?? nonEmpty(env.SWARM_CLI_TYPE);
    const payload = SubmitProposalRequestSchema.parse({
      memberId: nonEmpty(env.SWARM_MEMBER_ID),
      ...(cliRaw && CliTypeSchema.safeParse(cliRaw.toLowerCase()).success
        ? { cliType: CliTypeSchema.parse(cliRaw.toLowerCase()) }
        : {}),
      lens: nonEmpty(values.lens) ?? nonEmpty(env.SWARM_PULSE_LENS),
      title,
      summary,
      contractSpec: readTextOption(values.contract, values["contract-file"]),
      verifyCommand: nonEmpty(values["verify-cmd"]),
      ...(couplingScore !== undefined ? { couplingScore } : {}),
      proposedSlices: parseSlicesInput(values["slices-json"], values["slices-file"]),
    });

    const url = `${daemonUrl}/api/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId!)}/proposals`;
    const res = await postJson(fetchImpl, url, payload, SubmitProposalResponseSchema);
    const tag = res.fastTrackedWinner ? " [FAST-TRACK WINNER]" : "";
    stdout.write(`Submitted proposal ${res.proposal.id} ("${res.proposal.title}") on OR node ${res.node.id}${tag}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it propose: ${message}\n`);
    return 1;
  }
}

export async function runAdjudicateCli(options: FrontierCliOptions = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        winner: { type: "string" },
        rationale: { type: "string", short: "m" },
        "rationale-file": { type: "string" },
        contract: { type: "string" },
        "contract-file": { type: "string" },
        "verify-cmd": { type: "string" },
        "slices-json": { type: "string" },
        "slices-file": { type: "string" },
        "critiques-json": { type: "string" },
        "node-id": { type: "string" },
        "run-id": { type: "string" },
        daemon: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${ADJUDICATE_USAGE}\n`);
      return 0;
    }

    const { daemonUrl, runId, nodeId } = resolveFrontierContext(
      values.daemon,
      values["run-id"],
      values["node-id"],
      env,
      true,
    );
    const winningProposalId = nonEmpty(values.winner);
    if (!winningProposalId) throw new Error("Missing required --winner <proposal-id>");
    const rationale = readTextOption(values.rationale, values["rationale-file"]) ?? nonEmpty(positionals.join(" "));
    if (!rationale) throw new Error("Missing required --rationale <text>");

    const hasSlicesOpt = values["slices-json"] !== undefined || values["slices-file"] !== undefined;
    const slices = hasSlicesOpt ? parseSlicesInput(values["slices-json"], values["slices-file"]) : undefined;
    const critiques = nonEmpty(values["critiques-json"])
      ? z.array(ProposalCritiqueInputSchema).parse(JSON.parse(values["critiques-json"]!))
      : [];

    const payload = AdjudicateNodeRequestSchema.parse({
      memberId: nonEmpty(env.SWARM_MEMBER_ID),
      winningProposalId,
      rationale,
      contractSpec: readTextOption(values.contract, values["contract-file"]),
      verifyCommand: nonEmpty(values["verify-cmd"]),
      ...(slices !== undefined ? { slices } : {}),
      critiques,
    });

    const url = `${daemonUrl}/api/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId!)}/adjudicate`;
    const res = await postJson(fetchImpl, url, payload, AdjudicateNodeResponseSchema);
    stdout.write(
      `Adjudicated OR node ${res.node.id}: winner=${res.winningProposal.id}, spawned=${res.spawnedChildren.length} AND slice(s), archived=${res.recordedLedger.length} falsification(s)\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it adjudicate: ${message}\n`);
    return 1;
  }
}

export async function runFissionCli(options: FrontierCliOptions = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values } = parseArgs({
      args,
      options: {
        "slices-json": { type: "string" },
        "slices-file": { type: "string" },
        slice: { type: "string", multiple: true },
        contract: { type: "string" },
        "contract-file": { type: "string" },
        "verify-cmd": { type: "string" },
        "node-id": { type: "string" },
        "run-id": { type: "string" },
        daemon: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${FISSION_USAGE}\n`);
      return 0;
    }

    const { daemonUrl, runId, nodeId } = resolveFrontierContext(
      values.daemon,
      values["run-id"],
      values["node-id"],
      env,
      true,
    );

    const fromJson = parseSlicesInput(values["slices-json"], values["slices-file"]);
    const fromFlags = (values.slice ?? []).map(parseShorthandSlice);
    const slices = [...fromJson, ...fromFlags];
    if (slices.length === 0) {
      throw new Error("Provide at least one slice via --slices-file, --slices-json, or --slice");
    }

    const payload = FissionNodeRequestSchema.parse({
      memberId: nonEmpty(env.SWARM_MEMBER_ID),
      interfaceSpec: readTextOption(values.contract, values["contract-file"]),
      verifyCommand: nonEmpty(values["verify-cmd"]),
      slices,
    });

    const url = `${daemonUrl}/api/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId!)}/fission`;
    const res = await postJson(fetchImpl, url, payload, FissionNodeResponseSchema);
    stdout.write(`Fissioned node ${res.parentNode.id} into ${res.children.length} parallel slice(s)\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it fission: ${message}\n`);
    return 1;
  }
}

export async function runEscalateCli(options: FrontierCliOptions = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        reason: { type: "string", short: "m" },
        candidates: { type: "string" },
        hypothesis: { type: "string", multiple: true },
        "hypotheses-json": { type: "string" },
        "node-id": { type: "string" },
        "run-id": { type: "string" },
        daemon: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${ESCALATE_USAGE}\n`);
      return 0;
    }

    const { daemonUrl, runId, nodeId } = resolveFrontierContext(
      values.daemon,
      values["run-id"],
      values["node-id"],
      env,
      true,
    );

    const reason = nonEmpty(values.reason) ?? nonEmpty(positionals.join(" "));
    if (!reason) throw new Error("Missing required --reason <text>");

    const candidateCount = values.candidates !== undefined ? Number(values.candidates) : undefined;
    if (candidateCount !== undefined && (!Number.isInteger(candidateCount) || candidateCount < 2 || candidateCount > 12)) {
      throw new Error("--candidates must be an integer between 2 and 12");
    }

    const jsonHypotheses = nonEmpty(values["hypotheses-json"])
      ? z.array(z.string().trim().min(1)).parse(JSON.parse(values["hypotheses-json"]!))
      : [];
    const hypotheses = [...jsonHypotheses, ...(values.hypothesis ?? []).map(h => h.trim()).filter(Boolean)];

    const payload = EscalateNodeRequestSchema.parse({
      memberId: nonEmpty(env.SWARM_MEMBER_ID),
      reason,
      ...(candidateCount !== undefined ? { candidateCount } : {}),
      hypotheses,
    });

    const url = `${daemonUrl}/api/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId!)}/escalate`;
    const res = await postJson(fetchImpl, url, payload, EscalateNodeResponseSchema);
    stdout.write(`Escalated node ${res.node.id} into ${res.node.candidateCount}-way OR tournament\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it escalate: ${message}\n`);
    return 1;
  }
}

export async function runDeliverCli(options: FrontierCliOptions = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values, positionals } = parseArgs({
      args,
      options: {
        summary: { type: "string", short: "m" },
        "node-id": { type: "string" },
        "run-id": { type: "string" },
        daemon: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${DELIVER_USAGE}\n`);
      return 0;
    }

    const { daemonUrl, runId, nodeId } = resolveFrontierContext(
      values.daemon,
      values["run-id"],
      values["node-id"],
      env,
      true,
    );

    const summary = nonEmpty(values.summary) ?? nonEmpty(positionals.join(" "));
    if (!summary) throw new Error("Missing required --summary <text>");

    const payload = DeliverNodeRequestSchema.parse({
      memberId: nonEmpty(env.SWARM_MEMBER_ID),
      summary,
    });

    const url = `${daemonUrl}/api/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId!)}/deliver`;
    const res = await postJson(fetchImpl, url, payload, DeliverNodeResponseSchema);
    if (res.accepted) {
      stdout.write(
        `DELIVERED node ${res.node.id}: Oracle PASSED (exit=${res.oracle.exitCode})\n`,
      );
      return 0;
    }

    const scopeNote = res.oracle.violatedPaths.length > 0
      ? `\nOut-of-scope file modifications: ${res.oracle.violatedPaths.join(", ")}`
      : "";
    const outNote = res.oracle.output.trim() ? `\n${res.oracle.output.trim()}` : "";
    stderr.write(
      `REJECTED node ${res.node.id}: Oracle FAILED (exit=${res.oracle.exitCode})${scopeNote}${outNote}\n`,
    );
    return 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it deliver: ${message}\n`);
    return 1;
  }
}

export async function runLedgerCli(options: FrontierCliOptions = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const [action = "list", ...rest] = args;
    if (action === "--help" || action === "-h" || action === "help") {
      stdout.write(`${LEDGER_USAGE}\n`);
      return 0;
    }

    const { values } = parseArgs({
      args: rest,
      options: {
        hypothesis: { type: "string" },
        evidence: { type: "string" },
        rule: { type: "string" },
        source: { type: "string" },
        "node-id": { type: "string" },
        "run-id": { type: "string" },
        daemon: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${LEDGER_USAGE}\n`);
      return 0;
    }

    const { daemonUrl, runId, nodeId } = resolveFrontierContext(
      values.daemon,
      values["run-id"],
      values["node-id"],
      env,
      false,
    );
    const base = `${daemonUrl}/api/runs/${encodeURIComponent(runId)}/ledger`;

    if (action === "list") {
      const response = await fetchImpl(base);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      stdout.write(`${JSON.stringify(await response.json())}\n`);
      return 0;
    }

    if (action === "add") {
      const hypothesis = nonEmpty(values.hypothesis);
      const evidence = nonEmpty(values.evidence);
      if (!hypothesis || !evidence) {
        throw new Error("ledger add requires --hypothesis <text> and --evidence <text>");
      }
      const payload = CreateFalsificationRequestSchema.parse({
        nodeId: nodeId ?? null,
        memberId: nonEmpty(env.SWARM_MEMBER_ID) ?? null,
        ...(values.source
          ? { source: FalsificationSourceSchema.parse(values.source.trim().toUpperCase()) }
          : {}),
        hypothesis,
        evidence,
        ...(nonEmpty(values.rule) ? { constraintRule: nonEmpty(values.rule) } : {}),
      });
      const entry = await postJson(fetchImpl, base, payload, FalsificationEntrySchema);
      stdout.write(`Recorded falsification ${entry.id}: ${entry.constraintRule}\n`);
      return 0;
    }

    throw new Error(`Unknown ledger subcommand "${action}"`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it ledger: ${message}\n`);
    return 1;
  }
}

export async function runCalibrateCli(options: FrontierCliOptions = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values } = parseArgs({
      args,
      options: {
        cli: { type: "string" },
        domains: { type: "string" },
        "timeout-ms": { type: "string" },
        quick: { type: "boolean" },
        list: { type: "boolean" },
        daemon: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${CALIBRATE_USAGE}\n`);
      return 0;
    }

    const daemonUrl = (
      nonEmpty(values.daemon) ??
      nonEmpty(env.SWARM_DAEMON_URL) ??
      `http://127.0.0.1:${DEFAULT_DAEMON_PORT}`
    ).replace(/\/+$/, "");

    if (values.list) {
      const response = await fetchImpl(`${daemonUrl}/api/router/profiles`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const parsed = RouterProfilesResponseSchema.parse(await response.json());
      stdout.write(`${JSON.stringify(parsed, null, 2)}\n`);
      return 0;
    }

    const cliTypes = nonEmpty(values.cli)
      ? values.cli!.split(",").map(s => CliTypeSchema.parse(s.trim().toLowerCase()))
      : undefined;
    const domains = nonEmpty(values.domains)
      ? values.domains!.split(",").map(s => CapabilityDomainSchema.parse(s.trim().toLowerCase()))
      : undefined;
    const timeoutMs = values["timeout-ms"] !== undefined ? Number(values["timeout-ms"]) : undefined;

    const payload = CalibrateRouterRequestSchema.parse({
      ...(cliTypes ? { cliTypes } : {}),
      ...(domains ? { domains } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(values.quick ? { quick: true } : {}),
    });

    const res = await postJson(
      fetchImpl,
      `${daemonUrl}/api/router/calibrate`,
      payload,
      CalibrateRouterResponseSchema,
    );

    for (const probe of res.probes) {
      const status = probe.passed ? "PASS" : probe.timedOut ? "TIMEOUT" : "FAIL";
      stdout.write(
        `[${status}] ${probe.profileId} | domain=${probe.domain} | ${(probe.durationMs / 1000).toFixed(1)}s\n`,
      );
    }
    stdout.write(
      `Calibrated ${res.discoveredProfiles.length} profile(s) across ${res.probes.length} probe(s).\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it calibrate: ${message}\n`);
    return 1;
  }
}
