#!/usr/bin/env node
import { basename } from "node:path";
import {
  runApplyCli,
  runCancelCli,
  runDiffCli,
  runListCli,
  runLogsCli,
  runStartCli,
  runStatusCli,
  runWatchCli,
} from "./control.js";
import { runDaemonCli, runUiCli } from "./daemon-control.js";
import { runEmitCli } from "./emit.js";
import {
  runAdjudicateCli,
  runCalibrateCli,
  runDeliverCli,
  runEscalateCli,
  runFissionCli,
  runLedgerCli,
  runProposeCli,
} from "./frontier.js";
import { runHookCli } from "./hook.js";
import { runWrappedCommand } from "./run.js";
import { runDoctorCli, runSetupCli, runSkillsCli } from "./skills.js";

const usage = `Usage:
  User & Agent Control Plane (auto-connects to shared Desktop/Daemon SQLite store):
    swarm-it setup [options]
    swarm-it doctor [--json]
    swarm-it skills <install|status|uninstall> [--target all|dsh|codex|anti|agents] [--project]
    swarm-it daemon <ensure|start|stop|restart|status> [options]
    swarm-it start [options] <requirement...>
    swarm-it list [--here] [--status <status>] [--json]
    swarm-it status [run-id] [--json]
    swarm-it watch [run-id] [--json]
    swarm-it logs [run-id] [--member <id-or-name>] [--json]
    swarm-it diff [run-id] [--stat] [--json]
    swarm-it apply [run-id] [--json]
    swarm-it cancel [run-id] [--json]
    swarm-it ui [--web] [--no-open]

  Frontier Pulse & Telemetry Primitives (inside wrapped dsh / codex / agy / pi pulses):
    swarm-it propose --title <title> --summary <text> [options]
    swarm-it adjudicate --winner <proposal-id> --rationale <text> [options]
    swarm-it fission --slices-json <json> [options]
    swarm-it escalate --reason <text> [options]
    swarm-it deliver --summary <text> [options]
    swarm-it ledger <list|add> [options]
    swarm-it calibrate [options]
    swarm-it run [options] -- <command...>
    swarm-it emit [options]
    swarm-it hook [codex|agy|dsh|pi|generic]
    swarm-it-hook [codex|agy|dsh|pi|generic]`;

const args = process.argv.slice(2);
const invokedAsHook = basename(process.argv[1] ?? "") === "swarm-it-hook";

if (invokedAsHook) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    process.exitCode = 0;
  } else {
    process.exitCode = await runHookCli({ explicitCliType: args[0] });
  }
} else {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    if (!subcommand) {
      console.error(usage);
      process.exitCode = 1;
    } else {
      console.log(usage);
      process.exitCode = 0;
    }
  } else if (subcommand === "setup" || subcommand === "init") {
    process.exitCode = await runSetupCli({ args: rest });
  } else if (subcommand === "doctor") {
    process.exitCode = await runDoctorCli({ args: rest });
  } else if (subcommand === "skills" || subcommand === "skill") {
    process.exitCode = await runSkillsCli({ args: rest });
  } else if (subcommand === "daemon") {
    process.exitCode = await runDaemonCli({ args: rest });
  } else if (subcommand === "ui" || subcommand === "desktop" || subcommand === "open") {
    process.exitCode = await runUiCli({ args: rest });
  } else if (subcommand === "start" || subcommand === "launch") {
    process.exitCode = await runStartCli({ args: rest });
  } else if (subcommand === "list" || subcommand === "runs" || subcommand === "history") {
    process.exitCode = await runListCli({ args: rest });
  } else if (subcommand === "status" || subcommand === "inspect") {
    process.exitCode = await runStatusCli({ args: rest });
  } else if (subcommand === "watch") {
    process.exitCode = await runWatchCli({ args: rest });
  } else if (subcommand === "logs") {
    process.exitCode = await runLogsCli({ args: rest });
  } else if (subcommand === "diff") {
    process.exitCode = await runDiffCli({ args: rest });
  } else if (subcommand === "apply") {
    process.exitCode = await runApplyCli({ args: rest });
  } else if (subcommand === "cancel" || subcommand === "stop") {
    process.exitCode = await runCancelCli({ args: rest });
  } else if (subcommand === "hook") {
    if (rest.includes("--help") || rest.includes("-h")) {
      console.log(usage);
      process.exitCode = 0;
    } else {
      process.exitCode = await runHookCli({ explicitCliType: rest[0] });
    }
  } else if (subcommand === "run") {
    process.exitCode = await runWrappedCommand({ args: rest });
  } else if (subcommand === "propose") {
    process.exitCode = await runProposeCli({ args: rest });
  } else if (subcommand === "adjudicate") {
    process.exitCode = await runAdjudicateCli({ args: rest });
  } else if (subcommand === "fission") {
    process.exitCode = await runFissionCli({ args: rest });
  } else if (subcommand === "escalate") {
    process.exitCode = await runEscalateCli({ args: rest });
  } else if (subcommand === "deliver") {
    process.exitCode = await runDeliverCli({ args: rest });
  } else if (subcommand === "ledger") {
    process.exitCode = await runLedgerCli({ args: rest });
  } else if (subcommand === "calibrate") {
    process.exitCode = await runCalibrateCli({ args: rest });
  } else if (subcommand === "emit") {
    process.exitCode = await runEmitCli({ args: rest });
  } else {
    console.error(usage);
    process.exitCode = 1;
  }
}
